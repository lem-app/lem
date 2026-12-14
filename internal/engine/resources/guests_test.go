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
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

func TestGuestInputOpensNoCopyGate(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	const window = 600 * time.Millisecond
	e.copyWindow = window
	e.restart()
	copied := copiedCounter(e)
	a := e.createTerminal("a")
	own, _ := e.attach(a)
	defer own.Close()
	out := collect(own)
	waitClients(t, e, a, 1, 3*time.Second)
	waitWatch(t, e, a, 1)
	g2 := guest
	g2.Subject = "u_guest2"
	if e.grantShare(shrA, a, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "").State != resource.OpSucceeded ||
		e.grantShare(shrB, a, g2.Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	typ, err := e.m.openTerminal(context.Background(), e.guestLease(guest, shrA, trm(a), protocol.ActTerminalAttach), trm(a), provider.AttachControl, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer typ.Close()
	tout := collect(typ)
	view, err := e.m.openTerminal(context.Background(), e.guestLease(g2, shrB, trm(a), protocol.ActTerminalView), trm(a), provider.AttachView, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer view.Close()
	vout := collect(view)
	waitClients(t, e, a, 3, 3*time.Second)
	if typ.WantsCopies() || view.WantsCopies() {
		t.Errorf("a guest attachment takes copies (typist %v, viewer %v)", typ.WantsCopies(), view.WantsCopies())
	}
	if !own.CarriesCopies() || typ.CarriesCopies() || view.CarriesCopies() {
		t.Errorf("copy in the SYN reply: owner %v, typist %v, viewer %v; want true, false, false", own.CarriesCopies(), typ.CarriesCopies(), view.CarriesCopies())
	}
	if _, err := own.Write([]byte("echo first-$((40+2))\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has("first-42") }) {
		t.Fatal("no output")
	}
	time.Sleep(window + 400*time.Millisecond)
	if _, err := typ.Write([]byte(printfSet("from the typist", "typ"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has("typ-42") && tout.has("typ-42") }) {
		t.Fatal("the typist's command did not run")
	}
	time.Sleep(300 * time.Millisecond)
	if out.has(osc("from the typist")) || tout.has(osc("from the typist")) || vout.has(osc("from the typist")) || copied(a) != 0 {
		t.Fatalf("a typist's input opened the copy watch (%d copies)", copied(a))
	}
	time.Sleep(window + 400*time.Millisecond)
	if _, err := view.Write([]byte("x")); err != nil {
		t.Fatal(err)
	}
	typed(t, e, "=lem-"+a+":", printfSet("after the viewer", "vw"), "vw")
	time.Sleep(300 * time.Millisecond)
	if out.has(osc("after the viewer")) || vout.has(osc("after the viewer")) || copied(a) != 0 {
		t.Fatalf("a viewer's input opened the copy watch (%d copies)", copied(a))
	}
	_ = typ.Close()
	waitRunning(t, e, a) // started again, it reads from the owner's next input
	if _, err := own.Write([]byte(printfSet("from the owner", "own"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has(osc("from the owner")) }) {
		t.Fatal("the owner's copy did not arrive")
	}
	time.Sleep(300 * time.Millisecond)
	if tout.has(osc("from the owner")) || vout.has(osc("from the owner")) {
		t.Fatal("a copy reached a guest attachment")
	}
}

func TestTypistPausesProgramCopy(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	rec := &countingRunner{Runner: e.runner}
	e.runner = rec
	e.restart()
	copied := copiedCounter(e)
	a := e.createTerminal("a")
	own, _ := e.attach(a)
	defer own.Close()
	out := collect(own)
	waitClients(t, e, a, 1, 3*time.Second)
	waitWatch(t, e, a, 1)
	g2 := guest
	g2.Subject = "u_guest2"
	if e.grantShare(shrA, a, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Ann").State != resource.OpSucceeded ||
		e.grantShare(shrB, a, g2.Subject, protocol.RoleTerminalTypist, time.Hour, "Ben").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	var typs []*attach.Stream
	for _, p := range []struct {
		g   protocol.Principal
		shr string
	}{{guest, shrA}, {g2, shrB}} {
		s, err := e.m.openTerminal(context.Background(), e.guestLease(p.g, p.shr, trm(a), protocol.ActTerminalAttach), trm(a), provider.AttachControl, 80, 24)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		go func() { _, _ = drain(s) }()
		typs = append(typs, s)
	}
	waitWatch(t, e, a, 0)
	own2, _ := e.attach(a)
	defer own2.Close()
	go func() { _, _ = drain(own2) }()
	waitClients(t, e, a, 4, 3*time.Second)
	time.Sleep(300 * time.Millisecond)
	if n := e.m.CopyWatches(); n != 0 || e.srv.Pipes(t, "lem-"+a) != 0 {
		t.Fatalf("%d copy watches with typists attached", n)
	}
	if _, err := own.Write([]byte(printfSet("while they type", "wt"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has("wt-42") }) {
		t.Fatal("the owner's command did not run")
	}
	time.Sleep(500 * time.Millisecond)
	if out.has(osc("while they type")) || copied(a) != 0 {
		t.Fatalf("a copy reached the owner while a guest can type (%d copies)", copied(a))
	}
	// Each line goes to every attached client, so count distinct messages.
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		lines := map[string]bool{}
		joined := 0
		for _, m := range rec.seen() {
			if strings.Contains(m, copyPausedText) {
				lines[m] = true
			}
			if strings.Contains(m, `"Ben" joined`) {
				joined++
			}
		}
		for m := range lines {
			if strings.Count(m, copyPausedText) != 1 {
				return false
			}
		}
		return len(lines) == 1 && joined > 0
	}) {
		t.Fatalf("the pause is not said once: %q", rec.seen())
	}
	_ = typs[0].Close()
	time.Sleep(300 * time.Millisecond)
	if n := e.m.CopyWatches(); n != 0 {
		t.Fatalf("the watch is back with a typist attached (%d)", n)
	}
	_ = typs[1].Close()
	time.Sleep(copyResumeDelay / 3)
	if n := e.m.CopyWatches(); n != 0 || e.srv.Pipes(t, "lem-"+a) != 0 {
		t.Fatalf("the watch is back before copyResumeDelay (%d)", n)
	}
	waitRunning(t, e, a)
	typed(t, e, "=lem-"+a+":", printfSet("before the owner types again", "bo"), "bo")
	time.Sleep(500 * time.Millisecond)
	if n := e.srv.Pipes(t, "lem-"+a); n != 0 || out.has(osc("before the owner types again")) || copied(a) != 0 {
		t.Fatalf("the watch started again as the typists left read the panes with no input (%d pipes, %d copies)", n, copied(a))
	}
	if _, err := own.Write([]byte(printfSet("after they left", "al"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has(osc("after they left")) }) {
		t.Fatal("no copy after the last typist left")
	}
}

func TestTypistReturnKeepsCopyPause(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	a := e.createTerminal("a")
	own, _ := e.attach(a)
	defer own.Close()
	go func() { _, _ = drain(own) }()
	waitWatch(t, e, a, 1)
	if e.grantShare(shrA, a, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Ann").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	typist := func() *attach.Stream {
		s, err := e.m.openTerminal(context.Background(), e.guestLease(guest, shrA, trm(a), protocol.ActTerminalAttach), trm(a), provider.AttachControl, 80, 24)
		if err != nil {
			t.Fatal(err)
		}
		go func() { _, _ = drain(s) }()
		return s
	}
	first := typist()
	waitWatch(t, e, a, 0)
	_ = first.Close()
	waitClients(t, e, a, 1, 3*time.Second)
	time.Sleep(copyResumeDelay / 3)
	second := typist()
	defer second.Close()
	deadline := time.Now().Add(copyResumeDelay)
	for time.Now().Before(deadline) {
		if n := e.m.CopyWatches(); n != 0 || e.srv.Pipes(t, "lem-"+a) != 0 {
			t.Fatalf("the watch started while a typist was back (%d)", n)
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = second.Close()
	waitClients(t, e, a, 1, 3*time.Second)
	waitRunning(t, e, a)
	time.Sleep(300 * time.Millisecond)
	if n := e.srv.Pipes(t, "lem-"+a); n != 0 {
		t.Fatalf("the watch started again after copyResumeDelay opened %d pipes with no input", n)
	}
	if _, err := own.Write([]byte(" ")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.Pipes(t, "lem-"+a) > 0 }) {
		t.Fatal("no pipe after the owner's input")
	}
}

func TestJoinLineNameQuoted(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	rec := &countingRunner{Runner: e.runner}
	e.runner = rec
	e.restart()
	id := e.createTerminal("t")
	own, _ := e.attach(id)
	defer own.Close()
	go func() { _, _ = drain(own) }()
	waitClients(t, e, id, 1, 3*time.Second)
	for i, c := range []struct{ shr, display, want string }{
		{shrA, "Bob left, Carol joined (can type)", `Lem: "Bob left, Carol joined (can type)" joined (viewing)`},
		{shrB, `Eve" joined (can type), "Bob`, `"Eve joined (can type), Bob" joined (viewing)`},
		{"shr_01JDX5Q0Z8K3M4N5P6R7S8T9SC", `#{}[]$%^*~`, `Lem: Someone joined (viewing)`},
	} {
		p := guest
		p.Subject = fmt.Sprintf("u_guest%d", i)
		if o := e.grantShare(c.shr, id, p.Subject, protocol.RoleTerminalViewer, time.Hour, c.display); o.State != resource.OpSucceeded {
			t.Fatalf("share.grant: %+v %v", o, o.Error)
		}
		v, err := e.m.openTerminal(context.Background(), e.guestLease(p, c.shr, trm(id), protocol.ActTerminalView), trm(id), provider.AttachView, 80, 24)
		if err != nil {
			t.Fatal(err)
		}
		defer v.Close()
		go func() { _, _ = drain(v) }()
		// Lines may be coalesced: the event is a part of one.
		if !tmuxtest.Eventually(5*time.Second, func() bool {
			for _, m := range rec.seen() {
				if strings.Contains(m, c.want) {
					return true
				}
			}
			return false
		}) {
			t.Fatalf("join line for %q: %q, want %q", c.display, rec.seen(), c.want)
		}
	}
}

// The premise of TestViewerAloneKeepsWindowSize: without it, that test could
// pass on a tmux where its control does nothing.
func TestViewAtSYNSizePlanted(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.viewAtSYNSize = true
	a := e.createTerminal("a")
	sa := tmux.SessionName(a)
	winSize := func() string {
		return e.srv.Must(t, "display-message", "-p", "-t", "="+sa+":", "#{window_width}x#{window_height}")
	}
	own, _ := e.attach(a)
	go func() { _, _ = drain(own) }()
	if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 1 }) {
		t.Fatal("the owner never attached")
	}
	own.Resize(97, 31)
	if !tmuxtest.Eventually(5*time.Second, func() bool { return winSize() == "97x31" }) {
		t.Fatalf("the owner's size never applied: %s", winSize())
	}
	_ = own.Close()
	if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 0 }) {
		t.Fatal("the owner never left")
	}
	if e.grantShare(shrA, a, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	v, err := e.m.openTerminal(context.Background(), e.guestLease(guest, shrA, trm(a), protocol.ActTerminalView), trm(a), provider.AttachView, 150, 50)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	go func() { _, _ = drain(v) }()
	if c, r := v.Size(); c != 150 || r != 50 {
		t.Fatalf("the hook did not open the view at its SYN's size: %dx%d", c, r)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return winSize() != "97x31" }) {
		t.Fatalf("planted: a viewer alone at its SYN's size left the window at %s; the control's premise does not hold on this tmux", winSize())
	}
}

func TestViewGuardEndsViewersOnUnsafeBinding(t *testing.T) {
	// Serial: viewGuardEvery is the package's, read by every manager's guard.
	old := viewGuardEvery
	viewGuardEvery = 200 * time.Millisecond
	t.Cleanup(func() { viewGuardEvery = old })
	e := newEnv(t)
	a := e.createTerminal("a")
	own, _ := e.attach(a)
	defer own.Close()
	go func() { _, _ = drain(own) }()
	if e.grantShare(shrA, a, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	viewLease := func() *fakeLease { return e.guestLease(guest, shrA, trm(a), protocol.ActTerminalView) }
	view, err := e.m.openTerminal(context.Background(), viewLease(), trm(a), provider.AttachView, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer view.Close()
	vout := collect(view)
	waitClients(t, e, a, 2, 3*time.Second)
	time.Sleep(5 * viewGuardEvery)
	select {
	case <-view.Done():
		t.Fatal("the view attachment ended with safe bindings")
	default:
	}
	e.srv.Must(t, "bind-key", "-n", "F12", "switch-client", "-n")
	select {
	case <-view.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("a view attachment stayed open after a binding a read-only client can run was added")
	}
	select {
	case <-vout.eof:
	case <-time.After(5 * time.Second):
		t.Fatal("the view attachment's output did not end")
	}
	if !vout.has("viewing ended") {
		t.Error("the view attachment ended without saying why")
	}
	waitClients(t, e, a, 1, 5*time.Second)
	select {
	case <-own.Done():
		t.Fatal("the owner's attachment ended")
	default:
	}
	if _, err := e.m.openTerminal(context.Background(), viewLease(), trm(a), provider.AttachView, 80, 24); resource.CodeOf(err) != resource.ErrUnavailable {
		t.Fatalf("a view attachment with the binding in place: %v", err)
	}
}
