// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func clients(e *env, id string) int { return e.hold.info(id).Subscribers }

func waitClients(t *testing.T, e *env, id string, n int, d time.Duration) {
	t.Helper()
	if !eventually(d, func() bool { return clients(e, id) == n }) {
		t.Fatalf("subscribers of %s: %d, want %d within %v", id, clients(e, id), n, d)
	}
}

// An attachment is a snapshot stream: the terminal as it stands first, between a begin and an
// end, then the program's own bytes from the place the snapshot was cut at, and the shell's
// exit as the stream's last word.
func TestAttachmentIsSnapshotThenOutput(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	s, _ := e.attach(id)
	out := collect(s)
	if _, err := s.Write([]byte("echo before-$((6*7))\r")); err != nil {
		t.Fatal(err)
	}
	if !eventually(10*time.Second, func() bool { return out.has("before-42") }) {
		t.Fatalf("no output: %q", out.text())
	}
	_ = s.Close()
	<-out.eof
	out.mu.Lock()
	first := out.dats[0]
	out.mu.Unlock()
	if len(first) != 2 || first[0] != wire.TagSnapshot || first[1] != wire.SnapshotBegin {
		t.Fatalf("the first DAT is not a snapshot's begin: %q", first)
	}

	// A second attachment is drawn what the first one saw happen, from the snapshot alone.
	s2, _ := e.attach(id)
	out2 := collect(s2)
	if !eventually(10*time.Second, func() bool { return out2.has("before-42") }) {
		t.Fatalf("the snapshot does not hold what was printed before it: %q", out2.text())
	}
	out2.mu.Lock()
	open := false
	for _, p := range out2.dats {
		switch {
		case p[0] == wire.TagSnapshot && p[1] == wire.SnapshotBegin:
			open = true
		case p[0] == wire.TagSnapshot && p[1] == wire.SnapshotEnd:
			open = false
		case p[0] == wire.TagSnapshot && !open:
			t.Errorf("a chunk outside a snapshot: %q", p)
		case p[0] == tagStdout && open:
			t.Errorf("output inside a snapshot: %q", p)
		}
		if len(p) > wire.MaxSnapshotChunk {
			t.Errorf("a DAT of %d bytes", len(p))
		}
	}
	out2.mu.Unlock()
	if _, err := s2.Write([]byte("exit 3\r")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-out2.eof:
	case <-time.After(10 * time.Second):
		t.Fatal("the stream outlived the shell")
	}
	if got := string(s2.Exit()); got != `{"exit_code":3}` {
		t.Fatalf("the stream's last word: %q", got)
	}
	if !eventually(5*time.Second, func() bool {
		e.m.Reconcile(context.Background())
		r := e.row(id)
		return r.Terminal.Status.State == resource.TermExited && r.Terminal.Status.ExitCode != nil && *r.Terminal.Status.ExitCode == 3
	}) {
		t.Fatalf("the record after the exit: %+v", e.row(id).Terminal.Status)
	}
}

func TestCloseRevokeStopAndCap(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")

	s, _ := e.attach(id)
	waitClients(t, e, id, 1, 3*time.Second)
	_ = s.Close()
	waitClients(t, e, id, 0, time.Second)
	if !eventually(time.Second, func() bool { return e.m.Attached(id) == 0 }) {
		t.Fatal("slot not released")
	}

	s, l := e.attach(id)
	waitClients(t, e, id, 1, 3*time.Second)
	l.end() // revocation or lease expiry
	select {
	case <-s.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("lease end left the stream open")
	}
	waitClients(t, e, id, 0, 2*time.Second)
	// The slot is given back after the stream is done, and the eight that follow need them all.
	if !eventually(2*time.Second, func() bool { return e.m.Attached(id) == 0 }) {
		t.Fatal("slot not released after the lease's end")
	}

	var streams []*TermStream
	for i := 0; i < 8; i++ {
		st, _ := e.attach(id)
		streams = append(streams, st)
	}
	waitClients(t, e, id, 8, 5*time.Second)
	_, err := e.m.openTerminal(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), "control", 80, 24)
	if resource.CodeOf(err) != resource.ErrUnavailable {
		t.Fatalf("9th attachment: %v", err)
	}
	snap, _ := e.m.Snapshot()
	if *snap.Resources[0].Attached != 8 {
		t.Fatalf("inventory attached %d", *snap.Resources[0].Attached)
	}
	if o := e.op("stop", resource.OpTerminalStop, trm(id), `{}`); o.State != resource.OpSucceeded {
		t.Fatalf("stop: %+v", o)
	}
	for i, st := range streams {
		select {
		case <-st.Done():
		case <-time.After(2 * time.Second):
			t.Fatalf("stream %d survived terminal.stop", i)
		}
	}
	if !eventually(2*time.Second, func() bool { return e.m.Attached(id) == 0 }) {
		t.Fatalf("attach processes left: %d", e.m.Attached(id))
	}
	if err := openTerm(e, e.lease(trm(id), protocol.ActTerminalAttach), trm(id)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("attach to a stopped terminal: %v", err)
	}
}

// With every place taken, one closed and another opened at once is let in: the closed
// attachment's place is free when Close returns, not when its pump has wound down. The rest
// of the release is held back by the hook, as a slow machine would, and the cap still holds.
func TestReopenAtOnceAtTheCap(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	e.m.hooks.release = func() { time.Sleep(200 * time.Millisecond) }
	open := func() (*TermStream, error) {
		return e.m.openTerminal(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), "control", 80, 24)
	}
	var streams []*TermStream
	for i := 0; i < e.m.cfg.MaxAttachments; i++ {
		st, _ := e.attach(id)
		go drain(st)
		streams = append(streams, st)
	}
	t.Cleanup(func() {
		for _, st := range streams {
			_ = st.Close()
		}
	})
	for i := 0; i < 20; i++ {
		k := i % len(streams)
		_ = streams[k].Close()
		st, err := open()
		if err != nil {
			t.Fatalf("round %d: reopened at once after a close: %v", i, err)
		}
		go drain(st)
		streams[k] = st
		if _, err := open(); resource.CodeOf(err) != resource.ErrUnavailable {
			t.Fatalf("round %d: a ninth live attachment: %v", i, err)
		}
	}
	if n := e.m.Attached(id); n != e.m.cfg.MaxAttachments {
		t.Fatalf("attached %d, want %d", n, e.m.cfg.MaxAttachments)
	}
}

func TestNothingLeaks(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	cwd := filepath.Join(t.TempDir(), "cwdcanary")
	if err := os.Mkdir(cwd, 0o700); err != nil {
		t.Fatal(err)
	}
	o := e.op("k", resource.OpTerminalCreate, machine, fmt.Sprintf(`{"label":"labelcanary","cols":80,"rows":24,"cwd":%q}`, cwd))
	if o.State != resource.OpSucceeded {
		t.Fatalf("create: %+v", o)
	}
	id := o.Target.ID
	s, _ := e.attach(id)
	out := collect(s)
	waitClients(t, e, id, 1, 3*time.Second)
	_, _ = s.Write([]byte("echo TYPED_CANARY_$((6*7))\r"))
	if !eventually(3*time.Second, func() bool { return out.has("TYPED_CANARY_42") }) {
		t.Fatal("no echo")
	}
	_ = s.Close()
	// The attachment is let go by its reader, a moment after the close.
	<-out.eof
	if !eventually(5*time.Second, func() bool { return e.m.Attached(id) == 0 }) {
		t.Fatal("the closed attachment is still listed")
	}

	var msgs [][]byte
	enc := func(ch string, v any) {
		b, err := wire.EncodeV(ch, wire.MaxVersion, v)
		if err != nil {
			t.Fatalf("encode %T: %v", v, err)
		}
		msgs = append(msgs, b)
	}
	snap, _ := e.m.Snapshot()
	snap.ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
	enc(wire.ChanControl, snap)
	h := e.m.Hello(context.Background())
	enc(wire.ChanControl, wire.Hello{Envelope: wire.Envelope{ID: "01ARZ3NDEKTSV4RRFFQ69G5FAV"}, EngineVersion: "test", Proto: []int{1},
		MachineID: machineID, StateID: h.StateID, InventorySeq: h.InventorySeq, Degraded: h.Degraded, Capabilities: h.Capabilities})
	// The reply is sealed for the browser, and what it says is still no more than it must.
	rb, err := json.Marshal(o.Reply())
	if err == nil {
		err = wire.ValidateType("op_reply", rb)
	}
	if err != nil {
		t.Fatal(err)
	}
	msgs = append(msgs, rb)
	all := bytes.Join(msgs, []byte("\n"))
	for _, secret := range []string{"TYPED_CANARY", "cwdcanary", "lem-trm_", "holder.sock", e.hold.sock, "/bin/sh"} {
		if bytes.Contains(all, []byte(secret)) {
			t.Errorf("%q reached a control message:\n%s", secret, all)
		}
	}
	if !bytes.Contains(all, []byte("labelcanary")) {
		t.Error("the label is missing from the inventory")
	}
	j, _ := os.ReadFile(filepath.Join(e.dir, state.JournalName))
	if bytes.Contains(j, []byte("TYPED_CANARY")) {
		t.Error("terminal bytes reached the journal")
	}
	if !bytes.Contains(j, []byte(`"event":"operation"`)) || !bytes.Contains(j, []byte(`"event":"admission"`)) {
		t.Errorf("journal lacks operations or admissions:\n%s", j)
	}
	st, _ := os.ReadFile(filepath.Join(e.dir, state.FileName))
	if bytes.Contains(st, []byte("TYPED_CANARY")) {
		t.Error("terminal bytes reached state.json")
	}
	if strings.Contains(string(all), `"detail"`) {
		t.Error("error detail reached a control message")
	}
}
