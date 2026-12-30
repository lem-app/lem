// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/agentsetup"
	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/holdertest"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// These tests run the whole of the engine's terminal path: a browser's data channel, the
// host's stream handler, the resource manager, the holder, a shell. Nothing in it is a fake
// but the control plane and the browser.

type realTerminals struct {
	m    *resources.Manager
	hold *holdertest.Holder

	agentSock, openSock string
}

func (h *harness) realResources(store *state.Store, opened state.Opened) Resources {
	t := h.t
	var hold *holdertest.Holder
	if h.real != nil {
		// A restart: the terminals run on.
		h.real.m.Close()
		hold = h.real.hold
	} else {
		hold = holdertest.Start(t)
	}
	cfg := resources.Config{
		MachineID: testMachine, Owner: h.cp.owner,
		CPNow: func() (time.Time, bool) { return h.cp.cpNow(), true },
		Store: store, Opened: opened, Journal: state.OpenJournal(h.dir.Path()),
		Holder: hold, EngineUID: uint32(os.Getuid()),
		Debounce: 10 * time.Millisecond, ReconcileInterval: time.Hour,
	}
	if h.o.agents {
		// As the engine program wires it: the manager is there before the engine is.
		cfg.AgentView = func() bool { a := h.running.Load(); return a != nil && a.AgentView() }
		cfg.AgentSocket = filepath.Join(filepath.Dir(hold.Client.Socket), "lem", "agent.sock")
		if h.o.claude != "" {
			cfg.AgentSetup = agentsetup.Of(filepath.Join(h.o.claude, "lem"), h.o.claude, map[string]string{"CLAUDE_CONFIG_DIR": h.o.claude})
		}
	}
	if h.o.opens {
		cfg.OpenSocket = filepath.Join(filepath.Dir(hold.Client.Socket), "opens", "open.sock")
	}
	m, err := resources.New(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	for _, f := range h.o.faults {
		m.PlantFault(f)
	}
	h.real = &realTerminals{m: m, hold: hold, agentSock: cfg.AgentSocket, openSock: cfg.OpenSocket}
	if h.o.agents || h.o.opens {
		ctx, cancel := context.WithCancel(context.Background())
		ran := make(chan struct{})
		go func() { defer close(ran); m.Run(ctx) }()
		t.Cleanup(func() { cancel(); <-ran })
	}
	return FromManager(m)
}

// operate sends one operation of the owner's browser, as the control plane relays it, and opens
// the one reply. mut changes the permit.
func (h *harness) operate(kind protocol.Action, target protocol.Ref, args string, mut func(*protocol.OperationClaims)) wire.OperationReply {
	h.t.Helper()
	m := h.sendOperation(kind, target, args, mut)
	_, r := h.replyTo(m)
	return r
}

func (h *harness) sendOperation(kind protocol.Action, target protocol.Ref, args string, mut func(*protocol.OperationClaims)) *wire.OperationRequestMsg {
	h.t.Helper()
	key := rand16()
	doc := fmt.Sprintf(`{"key":%q,"kind":%q,"target":{"kind":%q,"id":%q},"args":%s}`, key, kind, target.Kind, target.ID, args)
	req := h.seal(doc)
	m := &wire.OperationRequestMsg{Request: protocol.EncodeBase64URL(req), Permit: h.cp.opPermit(h.t, req, key, mut)}
	h.sendOp(m)
	return m
}

func (h *harness) realTerminal() string { h.t.Helper(); return h.realTerminalNamed("work") }

func (h *harness) realTerminalNamed(label string) string {
	h.t.Helper()
	r := h.operate(protocol.ActTerminalCreate, protocol.Ref{Kind: protocol.KindMachine, ID: testMachine}, fmt.Sprintf(`{"label":%q,"cols":80,"rows":24}`, label), nil)
	if r.State != "succeeded" || r.Target == nil {
		h.t.Fatalf("terminal.create: %+v %+v", r, r.Error)
	}
	return r.Target.ID
}

func (h *harness) realShare(id string, role protocol.Role) {
	h.t.Helper()
	args := fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":%q},"role":%q,"not_after":%d}`,
		shareID, guestSub, role, h.cp.cpNow().Add(time.Hour).UnixMilli())
	// The control plane's own grant, in the clear, as it builds it.
	key := rand16()
	doc := []byte(fmt.Sprintf(`{"key":%q,"kind":"share.grant","target":{"kind":"terminal","id":%q},"not_after":%d,"args":%s}`,
		key, id, time.Now().Add(time.Minute).UnixMilli(), args))
	m := &wire.OperationRequestMsg{Request: protocol.EncodeBase64URL(doc), Permit: h.cp.opPermit(h.t, doc, key,
		func(c *protocol.OperationClaims) { c.Action, c.Resource = protocol.ActShareGrant, id })}
	h.sendOp(m)
	if r := h.result(m.ID); r.State != "succeeded" {
		h.t.Fatalf("share.grant: %+v %+v", r, r.Error)
	}
}

// shown is what the terminal shows and its size, asked of the holder itself.
func (r *realTerminals) shown(t *testing.T, id string) (text string, cols, rows uint16) {
	t.Helper()
	v, err := r.hold.Client.View(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	_ = v.SetReadDeadline(time.Now().Add(10 * time.Second))
	ev, err := v.Next()
	if err != nil || ev.Kind != ptyholder.EventSnapshot {
		t.Fatalf("snapshot of %s: %+v, %v", id, ev.Kind, err)
	}
	return string(ev.Data), ev.Cols, ev.Rows
}

func (r *realTerminals) waitShown(t *testing.T, id, want string, d time.Duration) bool {
	t.Helper()
	for end := time.Now().Add(d); ; time.Sleep(20 * time.Millisecond) {
		if text, _, _ := r.shown(t, id); strings.Contains(text, want) {
			return true
		}
		if time.Now().After(end) {
			return false
		}
	}
}

// termOpen opens a terminal stream and returns its SYN reply.
func (b *browser) termOpen(stream uint32, syn string) map[string]any {
	b.h.t.Helper()
	resp, reset := b.open(stream, syn)
	if reset != nil {
		b.h.t.Fatalf("open %s: %+v", syn, reset)
	}
	var reply map[string]any
	if err := json.Unmarshal(resp.Payload, &reply); err != nil {
		b.h.t.Fatalf("SYN reply %q: %v", resp.Payload, err)
	}
	return reply
}

// A terminal stream as the frame would have taken it so far.
type termSeen struct {
	// Every DAT's payload after its tag, by tag; all is every payload whole, in order.
	out     bytes.Buffer
	snaps   int
	notices [][]wire.NoticeItem
	sizes   [][2]uint16
	all     [][]byte
	fin     bool
}

// read takes the stream's frames until ok says so or d has passed.
func (b *browser) read(stream uint32, seen *termSeen, d time.Duration, ok func() bool) bool {
	return b.readAll(map[uint32]*termSeen{stream: seen}, d, ok)
}

// readAll does so for several streams of one connection.
func (b *browser) readAll(streams map[uint32]*termSeen, d time.Duration, ok func() bool) bool {
	deadline := time.After(d)
	for !ok() {
		select {
		case f := <-b.frames:
			seen := streams[f.StreamID]
			if seen == nil {
				continue
			}
			if f.Flags&swsp.FlagFIN != 0 {
				seen.fin = true
			}
			p := f.Payload
			if f.IsSYN() || f.IsFIN() || len(p) == 0 {
				continue
			}
			seen.all = append(seen.all, append([]byte(nil), p...))
			switch p[0] {
			case tagStdout:
				seen.out.Write(p[1:])
			case wire.TagSnapshot:
				if s, err := wire.DecodeSnapshot(p); err == nil {
					if s.Op == wire.SnapshotBegin {
						seen.snaps++
					}
					seen.out.Write(s.Text)
				}
			case wire.TagNotice:
				if items, err := wire.DecodeNotice(p); err == nil {
					seen.notices = append(seen.notices, items)
				}
			case wire.TagSize:
				if c, r, err := wire.DecodeSize(p); err == nil {
					seen.sizes = append(seen.sizes, [2]uint16{c, r})
				}
			}
		case <-deadline:
			return ok()
		}
	}
	return true
}

// carries says whether any DAT of the stream holds the text.
func (s *termSeen) carries(text string) bool {
	for _, p := range s.all {
		if bytes.Contains(p, []byte(text)) {
			return true
		}
	}
	return bytes.Contains(s.out.Bytes(), []byte(text))
}

func (s *termSeen) noticed(kind byte) bool {
	for _, items := range s.notices {
		for _, it := range items {
			if it.Kind == kind {
				return true
			}
		}
	}
	return false
}

func stdin(text string) []byte { return append([]byte{tagStdin}, text...) }

func resize(cols, rows uint16) []byte {
	return []byte{tagResize, byte(cols), byte(cols >> 8), byte(rows), byte(rows >> 8)}
}

// The SYN reply names the snapshot path, and the stream is a snapshot between its begin and
// its end and then the program's own bytes.
func TestTerminalStreamIsSnapshotThenBytes(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{real: true})
	id := h.realTerminal()
	b := h.establish(browserOpts{res: id})
	if reply := b.termOpen(1, terminalSYN(id)); reply["snapshot"] != true || reply["scroll"] != nil || reply["history"] != nil {
		t.Fatalf("SYN reply %v", reply)
	}
	var seen termSeen
	if !b.read(1, &seen, 10*time.Second, func() bool {
		n := len(seen.all)
		return n > 0 && seen.all[n-1][0] == wire.TagSnapshot && seen.all[n-1][1] == wire.SnapshotEnd
	}) {
		t.Fatalf("no whole snapshot: % x", seen.all)
	}
	if seen.all[0][0] != wire.TagSnapshot || seen.all[0][1] != wire.SnapshotBegin || seen.snaps != 1 {
		t.Fatalf("the stream did not begin with a snapshot: % x", seen.all[0])
	}
	n := len(seen.all)
	b.send(1, swsp.FlagDAT, stdin("echo typed-$((6*7))\n"))
	if !b.read(1, &seen, 10*time.Second, func() bool { return strings.Contains(seen.out.String(), "typed-42") }) {
		t.Fatalf("the shell's answer never came: %q", seen.out.String())
	}
	for _, p := range seen.all[n:] {
		if p[0] != tagStdout {
			t.Fatalf("after the snapshot, a DAT that is not output: % x", p)
		}
	}
}

// A view-only guest can cause nothing at the terminal. Three things stand between what such a
// guest sends and the shell: the host passes none of a view stream's DATs on, the attachment
// has nothing to send input with, and its subscription at the holder is one that cannot
// type. The planted case takes the first two away, and the attack then succeeds; with either
// of the two taken away alone it still fails.
func TestViewOnlyGuestCausesNothingAtTheTerminal(t *testing.T) {
	parallel(t)
	for _, c := range []struct {
		name               string
		noFilter, asTypist bool
	}{
		{"a view-only guest", false, false},
		// Either of the two alone stops it: each is tried without the other.
		{"no view filter alone", true, false},
		{"a view attachment that can type alone", false, true},
		{"planted: no view filter, and a view attachment that can type", true, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			tc := struct{ planted bool }{c.noFilter && c.asTypist}
			o := harnessOpts{cp: sharingCP, real: true}
			o.hooks.noViewFilter = c.noFilter
			if c.asTypist {
				o.faults = []resources.Fault{resources.FaultViewCanType}
			}
			h := newHarness(t, o)
			id := h.realTerminal()
			h.realShare(id, protocol.RoleTerminalViewer)
			owner := h.establish(browserOpts{res: id})
			owner.termOpen(1, terminalSYN(id))
			var own termSeen
			owner.send(1, swsp.FlagDAT, stdin("echo owner-$((6*7))\n"))
			if !owner.read(1, &own, 10*time.Second, func() bool { return strings.Contains(own.out.String(), "owner-42") }) {
				t.Fatalf("the owner's shell never answered: %q", own.out.String())
			}

			g := h.establish(browserOpts{res: id, permitMut: guestPermit(protocol.ActTerminalView)})
			// A size in the SYN that is not the terminal's: it must change nothing.
			reply := g.termOpen(1, fmt.Sprintf(`{"type":"terminal","resource":%q,"mode":"view","cols":33,"rows":11}`, id))
			if reply["snapshot"] != true || reply["cols"] != float64(80) || reply["rows"] != float64(24) {
				t.Fatalf("the viewer's SYN reply: %v", reply)
			}
			var seen termSeen
			if !g.read(1, &seen, 10*time.Second, func() bool { return strings.Contains(seen.out.String(), "owner-42") }) {
				t.Fatalf("the viewer does not see the terminal: %q", seen.out.String())
			}
			// The key that signals what runs in the terminal, a command, a size.
			g.send(1, swsp.FlagDAT, stdin("\x03"))
			g.send(1, swsp.FlagDAT, stdin("echo viewer-$((6*7))\n"))
			g.send(1, swsp.FlagDAT, resize(41, 13))
			g.send(1, swsp.FlagDAT, []byte{5, 3, 0})
			// The owner types after it, so the wait below ends when the shell has had its turn.
			owner.send(1, swsp.FlagDAT, stdin("echo after-$((6*7))\n"))
			// With the controls away the viewer's interrupt may take the owner's line with it.
			if !h.real.waitShown(t, id, "after-42", 5*time.Second) && !tc.planted {
				t.Fatal("the owner's shell never answered again")
			}
			time.Sleep(300 * time.Millisecond)
			text, cols, rows := h.real.shown(t, id)
			typed, sized := strings.Contains(text, "viewer-42") || strings.Contains(text, "^C"), cols != 80 || rows != 24
			if !tc.planted && (typed || sized) {
				t.Fatalf("a viewer's input reached the terminal: %v, its resize: %v (size %dx%d, shown %q)", typed, sized, cols, rows, text)
			}
			// The size is not asked of here: with the owner at work in the terminal a frame
			// that only resizes does not size it, whatever its subscription is.
			if tc.planted && !typed {
				t.Fatalf("with the controls taken away, a viewer's input reached the terminal: %v, its resize: %v", typed, sized)
			}

			// What a viewer may not ask for by operation either, and its stream's end ends
			// only its own attachment.
			asGuest := func(c *protocol.OperationClaims) { c.Subject = guestSub }
			if r := h.result(h.sendOperation(protocol.ActTerminalStop, protocol.Ref{Kind: protocol.KindTerminal, ID: id}, `{}`, asGuest).ID); !h.refusedClear(r) || r.Reason != "principal" {
				t.Fatalf("a viewer stopped the terminal: %+v", r)
			}
			g.send(1, swsp.FlagFIN, nil)
			owner.send(1, swsp.FlagDAT, stdin("echo still-$((6*7))\n"))
			if !owner.read(1, &own, 10*time.Second, func() bool { return strings.Contains(own.out.String(), "still-42") }) {
				t.Fatalf("the terminal did not outlive the viewer's stream: %q", own.out.String())
			}
		})
	}
}

// A guest who can type cannot keep the terminal's size from the owner at work in it, nor have
// it sized over and over: a frame that only resizes takes the size from none that is typed
// in, and one that is typed in too takes it no more often than every two seconds and then
// sizes it at most ten times a second.
func TestTypingGuestCannotFlapTheTerminalsSize(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{cp: sharingCP, real: true})
	id := h.realTerminal()
	h.realShare(id, protocol.RoleTerminalTypist)
	owner := h.establish(browserOpts{res: id})
	owner.termOpen(1, terminalSYN(id))
	var own termSeen
	owner.send(1, swsp.FlagDAT, stdin("echo owner-$((6*7))\n"))
	if !owner.read(1, &own, 10*time.Second, func() bool { return strings.Contains(own.out.String(), "owner-42") }) {
		t.Fatalf("the owner's shell never answered: %q", own.out.String())
	}
	g := h.establish(browserOpts{res: id, permitMut: guestPermit(protocol.ActTerminalAttach)})
	g.termOpen(1, fmt.Sprintf(`{"type":"terminal","resource":%q,"mode":"control","cols":80,"rows":24}`, id))

	// The sizes the terminal has, read as fast as the holder says them, while the guest
	// asks for two sizes in turn.
	flap := func(d time.Duration, guestTypes bool) (changes int, notOwners int, reads int) {
		size := func() (uint16, uint16) {
			_, ti, err := h.real.hold.Client.Status(context.Background(), id)
			if err != nil {
				t.Fatal(err)
			}
			return ti.Cols, ti.Rows
		}
		lc, lr := size()
		end := time.Now().Add(d)
		for i := 0; time.Now().Before(end); i++ {
			g.send(1, swsp.FlagDAT, resize(uint16(90+10*(i%2)), uint16(28+2*(i%2))))
			if i%20 == 0 {
				owner.send(1, swsp.FlagDAT, stdin(" "))
				if guestTypes {
					g.send(1, swsp.FlagDAT, stdin(" "))
				}
			}
			time.Sleep(10 * time.Millisecond)
			c, r := size()
			reads++
			if c != lc || r != lr {
				changes++
			}
			if c != 80 || r != 24 {
				notOwners++
			}
			lc, lr = c, r
		}
		return
	}
	if changes, off, reads := flap(3*time.Second, false); changes != 0 || off != 0 {
		t.Fatalf("a guest that only resized changed the size %d times; the terminal was not at the owner's size in %d of %d reads", changes, off, reads)
	}
	// A guest that types as well is at work there too: the size goes back and forth, slowly.
	if changes, _, reads := flap(5*time.Second, true); changes > 5*10+10 {
		t.Fatalf("a guest that typed and resized changed the size %d times in five seconds (%d reads)", changes, reads)
	}
}

// A program's copy reaches the owner's typing frame as the one sequence the frame takes for
// it, and nobody else in any form: not a viewer, not the owner's own view-mode frame, and
// not a guest who can type, though the holder hands a copy to every subscription that can.
// While such a guest is attached no copy goes to the owner either: the program that made
// it may be the guest's. A program's question for the clipboard reaches no frame.
// With the engine's rule taken away, the guest gets the copy.
func TestProgramCopyReachesOnlyTheOwnersTypingFrame(t *testing.T) {
	parallel(t)
	// Typed in two pieces, so the shell's echo of the command holds neither the text nor
	// what it is in base64.
	copyOf := func(tail string) (cmd, text, b64 string) {
		text = "copied-" + tail
		return `printf '\033]52;c;%s\007' $(printf 'copied-%s' ` + tail + ` | base64); echo done-` + tail + `-$((6*7))` + "\n",
			text, base64.StdEncoding.EncodeToString([]byte(text))
	}
	for _, tc := range []struct {
		name    string
		planted bool
	}{
		{"the engine's rule for copies", false},
		{"planted: a copy goes to whoever's subscription it came on", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := harnessOpts{cp: sharingCP, real: true}
			if tc.planted {
				o.faults = []resources.Fault{resources.FaultCopiesToAnyone}
			}
			h := newHarness(t, o)
			id := h.realTerminal()
			h.realShare(id, protocol.RoleTerminalTypist)
			owner := h.establish(browserOpts{res: id})
			if reply := owner.termOpen(1, terminalSYN(id)); reply["copy"] != true {
				t.Fatalf("the owner's SYN reply: %v", reply)
			}
			if reply := owner.termOpen(3, viewSYN(id)); reply["copy"] == true {
				t.Fatalf("the owner's view-mode SYN reply: %v", reply)
			}
			g := h.establish(browserOpts{res: id, permitMut: guestPermit(protocol.ActTerminalAttach)})
			if reply := g.termOpen(1, viewSYN(id)); reply["copy"] == true {
				t.Fatalf("the guest's view SYN reply: %v", reply)
			}
			own, ownView, guestView, guestType := &termSeen{}, &termSeen{}, &termSeen{}, &termSeen{}
			ownerStreams := map[uint32]*termSeen{1: own, 3: ownView}
			guestStreams := map[uint32]*termSeen{1: guestView, 3: guestType}

			// The owner's program copies, and asks what the clipboard holds.
			cmd, text, b64 := copyOf("one")
			owner.send(1, swsp.FlagDAT, stdin(`printf '\033]52;c;\077\007'; `+cmd))
			if !owner.readAll(ownerStreams, 10*time.Second, func() bool { return own.carries("done-one-42") }) {
				t.Fatalf("the shell never answered: %q", own.out.String())
			}
			owner.readAll(ownerStreams, 500*time.Millisecond, func() bool { return false })
			g.readAll(guestStreams, 500*time.Millisecond, func() bool { return guestView.carries("done-one-42") })
			if n := strings.Count(own.out.String(), "\x1b]52;c;"+b64+"\x07"); n != 1 {
				t.Fatalf("the owner's typing frame got the copy %d times: %q", n, own.out.String())
			}
			for name, s := range map[string]*termSeen{"the owner's view-mode frame": ownView, "a guest's view": guestView} {
				if !s.carries("done-one-42") {
					t.Fatalf("%s does not see the terminal: %q", name, s.out.String())
				}
				if s.carries(b64) || s.carries(text) || s.carries("\x1b]52") {
					t.Fatalf("%s got the copy: %q", name, s.out.String())
				}
			}
			for name, s := range map[string]*termSeen{"the owner's typing frame": own, "the owner's view-mode frame": ownView, "a guest's view": guestView} {
				if s.carries("]52;c;?") {
					t.Fatalf("%s got the program's question for the clipboard: %q", name, s.out.String())
				}
			}

			// A guest who can type attaches, and types a command that copies.
			if reply := g.termOpen(3, terminalSYN(id)); reply["copy"] == true {
				t.Fatalf("the guest's SYN reply: %v", reply)
			}
			cmd, text, b64 = copyOf("two")
			g.send(3, swsp.FlagDAT, stdin(cmd))
			if !g.readAll(guestStreams, 10*time.Second, func() bool { return guestType.carries("done-two-42") }) {
				t.Fatalf("the guest's shell never answered: %q", guestType.out.String())
			}
			g.readAll(guestStreams, 500*time.Millisecond, func() bool { return false })
			// The owner types too: its own keys do not make the guest's program's copy its own.
			cmd3, text3, b643 := copyOf("three")
			owner.send(1, swsp.FlagDAT, stdin(cmd3))
			owner.readAll(ownerStreams, 10*time.Second, func() bool { return own.carries("done-three-42") })
			owner.readAll(ownerStreams, 500*time.Millisecond, func() bool { return false })
			g.readAll(guestStreams, 500*time.Millisecond, func() bool { return false })
			leaked := ""
			for name, s := range map[string]*termSeen{"the guest's typing frame": guestType, "the guest's view": guestView,
				"the owner's typing frame, with a guest typing": own, "the owner's view-mode frame": ownView} {
				for _, c := range []string{b64, text, b643, text3} {
					if s.carries(c) {
						leaked = name
					}
				}
			}
			if (leaked != "") != tc.planted {
				t.Fatalf("a copy made while a guest can type reached %q (planted %v)", leaked, tc.planted)
			}
			if !own.noticed(wire.NoticeCopyPaused) && !tc.planted {
				own2 := own
				// A frame is sent one notice in ten seconds, and has just been sent who came.
				owner.readAll(ownerStreams, 13*time.Second, func() bool { return own2.noticed(wire.NoticeCopyPaused) })
				if !own.noticed(wire.NoticeCopyPaused) {
					t.Fatalf("the owner was not told that copies are paused: %v", own.notices)
				}
			}
		})
	}
}
