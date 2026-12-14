// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package resources

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func clients(e *env, id string) int { return e.srv.Clients(e.t, "lem-"+id) }

func waitClients(t *testing.T, e *env, id string, n int, d time.Duration) {
	t.Helper()
	if !tmuxtest.Eventually(d, func() bool { return clients(e, id) == n }) {
		t.Fatalf("clients of %s: %d, want %d within %v", id, clients(e, id), n, d)
	}
}

// The attach stream carries bytes both ways through the fork's
// ShellHandler in a PTY.
func TestTerminalStreamIO(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	s, _ := e.attach(id)
	defer s.Close()
	out := collect(s)
	waitClients(t, e, id, 1, 3*time.Second)
	if _, err := s.Write([]byte("echo LEM_$((40+2))_OK\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(3*time.Second, func() bool { return out.has("LEM_42_OK") }) {
		t.Fatal("no output through the stream")
	}
	s.Resize(100, 30)
	if !tmuxtest.Eventually(3*time.Second, func() bool {
		w, _ := e.srv.Run("display-message", "-p", "-t", "=lem-"+id+":", "#{window_width}")
		return w == "100"
	}) {
		t.Fatal("resize did not reach tmux")
	}
	if e.m.Attached(id) != 1 {
		t.Fatalf("attached %d", e.m.Attached(id))
	}
}

// A touch drag is a run of scrolls (tag 5): each reaches the attached client
// as a redraw showing where copy mode now is, also once the pane has sat in
// copy mode a while, and the time each takes is logged.
func TestTerminalScrollRedraws(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")
	s, _ := e.attach(id)
	defer s.Close()
	out := collect(s)
	waitClients(t, e, id, 1, 3*time.Second)
	if _, err := s.Write([]byte("seq 1 3000\r")); err != nil {
		t.Fatal(err)
	}
	// The history is in place once seq has finished: its last line, then
	// the prompt, on the pane's screen as tmux holds it. The client's bytes
	// cannot say so: tmux sends a client what draws the screen, not each
	// line (here "3000\x1b[K\r\n", never "3000\r\n"), and output it reads
	// in one go is drawn as its last screenful, so a line scrolled off
	// within that read is never sent. On a loaded machine the echo of the
	// typed command goes that way too; waiting on it, the test either
	// never saw it or, seeing it first, scrolled before seq had printed.
	done := regexp.MustCompile(`(?m)^3000\n\$ *$`)
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		screen, err := e.srv.Run("capture-pane", "-p", "-t", "=lem-"+id+":")
		return err == nil && done.MatchString(screen)
	}) {
		screen, _ := e.srv.Run("capture-pane", "-p", "-t", "=lem-"+id+":")
		t.Fatalf("seq did not finish; the pane shows:\n%s", screen)
	}
	// And the client was sent seq's last line, besides the typed command
	// (which it may or may not have been sent).
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		out.mu.Lock()
		defer out.mu.Unlock()
		b := out.buf.String()
		return strings.Count(b, "3000") > strings.Count(b, "seq 1 3000")
	}) {
		t.Fatal("no output reached the client")
	}
	pos := 0
	for round, gap := range []time.Duration{0, 1500 * time.Millisecond, 0} {
		time.Sleep(gap)
		for _, n := range []int{3, 2, 2, 3, 2, 3, 2, 3} {
			t0 := time.Now()
			s.Scroll(n)
			ran := time.Since(t0)
			pos += n
			want := fmt.Sprintf("[%d/", pos)
			if !tmuxtest.Eventually(2*time.Second, func() bool { return out.has(want) }) {
				t.Fatalf("round %d: scrolled to %d, and the client shows no %s", round, pos, want)
			}
			t.Logf("round %d: scroll %d to %d: tmux call %v, redraw %v", round, n, pos, ran.Round(time.Millisecond), time.Since(t0).Round(time.Millisecond))
		}
	}
}

// a program's OSC 52 query is never answered with what another
// terminal copied. tmux answers a query itself, from its newest paste
// buffer, when set-clipboard is on (server-wide), and a program's OSC 52
// then makes one; measured on 3.2a, 3.3a and 3.5a, a hook deleting the
// buffer still loses the race to a pane that floods queries. So Lem's tmux
// keeps set-clipboard off, as tmux.conf sets it and attaching leaves it:
// terminal A copies, terminal B (another session on the server, as the
// far end of an ssh would) queries, and the reply carries no text. The
// same query with the option on reads A's copy: the probe sees a leak.
func TestTerminalCopyQueryUnanswered(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	a := e.createTerminal("a")
	b := e.createTerminal("b")
	sa, _ := e.attach(a)
	defer sa.Close()
	sb, _ := e.attach(b)
	defer sb.Close()
	outA, outB := collect(sa), collect(sb)
	waitClients(t, e, a, 1, 3*time.Second)
	waitClients(t, e, b, 1, 3*time.Second)
	query := func(mark string) string {
		t.Helper()
		// "secret-copy" in base64, copied in A; then B asks and shows,
		// base64 between the marks, whatever came back within 2 s (raw, so
		// a reply is read as it comes; POSIX tools, whatever the shell).
		if _, err := sa.Write([]byte(`printf '\033]52;c;%s\007' c2VjcmV0LWNvcHk=; echo copied-` + mark + `-$((6*7))` + "\r")); err != nil {
			t.Fatal(err)
		}
		if !tmuxtest.Eventually(3*time.Second, func() bool { return outA.has("copied-" + mark + "-42") }) {
			t.Fatal("terminal A did not copy")
		}
		cmd := `stty raw -echo; printf '\033]52;c;?\007'; r=$(timeout --foreground 2 dd bs=4096 count=1 2>/dev/null | base64 | tr -d '\n'); stty sane; echo "` + mark + `[$r]"` + "\r"
		if _, err := sb.Write([]byte(cmd)); err != nil {
			t.Fatal(err)
		}
		re := regexp.MustCompile(mark + `\[([A-Za-z0-9+/=]*)\]`)
		var got string
		if !tmuxtest.Eventually(6*time.Second, func() bool {
			outB.mu.Lock()
			defer outB.mu.Unlock()
			m := re.FindStringSubmatch(outB.buf.String())
			if m != nil {
				got = m[1]
			}
			return m != nil
		}) {
			t.Fatalf("terminal B's query never finished (%s)", mark)
		}
		raw, err := base64.StdEncoding.DecodeString(got)
		if err != nil {
			t.Fatalf("%s: %q: %v", mark, got, err)
		}
		return string(raw)
	}
	if v := e.srv.Must(t, "show-options", "-s", "-v", "set-clipboard"); v == "on" {
		t.Fatalf("set-clipboard is on after attach: tmux answers OSC 52 queries")
	}
	if got := query("off"); strings.Contains(got, "]52") {
		t.Fatalf("terminal B's OSC 52 query was answered: %q (terminal A copied c2VjcmV0LWNvcHk=)", got)
	}
	e.srv.Must(t, "set-option", "-s", "set-clipboard", "on")
	if got := query("on"); !strings.Contains(got, "]52;") || !strings.Contains(got, "c2VjcmV0LWNvcHk=") {
		t.Fatalf("the probe cannot see a leak: with set-clipboard on, B read %q", got)
	}
}

// FIN (the stream's Close) drops the tmux client within 1 s;
// revocation (the lease's Done) and terminal.stop end the attach process
// too (within 2 s); a 9th attachment is refused.
func TestCloseRevokeStopAndCap(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.createTerminal("t")

	s, _ := e.attach(id)
	waitClients(t, e, id, 1, 3*time.Second)
	_ = s.Close()
	waitClients(t, e, id, 0, time.Second)
	if !tmuxtest.Eventually(time.Second, func() bool { return e.m.Attached(id) == 0 }) {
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

	var streams []*attach.Stream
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
	if !tmuxtest.Eventually(2*time.Second, func() bool { return e.m.Attached(id) == 0 }) {
		t.Fatalf("attach processes left: %d", e.m.Attached(id))
	}
	if err := openTerm(e, e.lease(trm(id), protocol.ActTerminalAttach), trm(id)); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("attach to a stopped terminal: %v", err)
	}
}

// Typed terminal bytes, the cwd and tmux names reach no
// control message and not the journal; the label does reach the inventory.
func TestNothingLeaks(t *testing.T) {
	t.Parallel()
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
	if !tmuxtest.Eventually(3*time.Second, func() bool { return out.has("TYPED_CANARY_42") }) {
		t.Fatal("no echo")
	}
	_ = s.Close()

	var msgs [][]byte
	enc := func(ch string, v any) {
		b, err := wire.Encode(ch, v)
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
	r := o.Result("01ARZ3NDEKTSV4RRFFQ69G5FAV")
	r.ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
	enc(wire.ChanControl, r)
	all := bytes.Join(msgs, []byte("\n"))
	for _, secret := range []string{"TYPED_CANARY", "cwdcanary", "lem-trm_", "tmux.sock", e.srv.Sock, "/bin/sh"} {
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
