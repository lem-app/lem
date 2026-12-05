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
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// SECURE (ADR-0010 §16 item 5, with #189's input gate): a guest's input,
// a typist's or a viewer's, never opens the terminal's program-copy watch,
// and no guest attachment is handed a copy. The owner's attachment takes
// copies, so the watch runs; after a quiet spell longer than its window,
// a copy the typist's own input makes reaches no one, nor one printed
// just after a viewer's (dropped) input; the owner's next copy reaches the
// owner alone.
func TestGuestInputOpensNoCopyGate(t *testing.T) {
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
		t.Errorf("SECURE: a guest attachment takes copies (typist %v, viewer %v)", typ.WantsCopies(), view.WantsCopies())
	}
	// The pane prints while the watch reads it, then a quiet spell closes it.
	if _, err := own.Write([]byte("echo first-$((40+2))\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has("first-42") }) {
		t.Fatal("no output")
	}
	time.Sleep(window + 400*time.Millisecond)
	// The typist's own input makes a copy.
	if _, err := typ.Write([]byte(printfSet("from the typist", "typ"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has("typ-42") && tout.has("typ-42") }) {
		t.Fatal("the typist's command did not run")
	}
	time.Sleep(300 * time.Millisecond)
	if out.has(osc("from the typist")) || tout.has(osc("from the typist")) || vout.has(osc("from the typist")) || copied(a) != 0 {
		t.Fatalf("SECURE: a typist's input opened the copy watch (%d copies)", copied(a))
	}
	time.Sleep(window + 400*time.Millisecond)
	// A viewer's input (dropped) opens nothing either: a copy printed just
	// after it, by no attachment's input, reaches no one.
	if _, err := view.Write([]byte("x")); err != nil {
		t.Fatal(err)
	}
	typed(t, e, "=lem-"+a+":", printfSet("after the viewer", "vw"), "vw")
	time.Sleep(300 * time.Millisecond)
	if out.has(osc("after the viewer")) || vout.has(osc("after the viewer")) || copied(a) != 0 {
		t.Fatalf("SECURE: a viewer's input opened the copy watch (%d copies)", copied(a))
	}
	// The owner's copy reaches the owner, and no guest.
	if _, err := own.Write([]byte(printfSet("from the owner", "own"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has(osc("from the owner")) }) {
		t.Fatal("the owner's copy did not arrive")
	}
	time.Sleep(300 * time.Millisecond)
	if tout.has(osc("from the owner")) || vout.has(osc("from the owner")) {
		t.Fatal("SECURE: a copy reached a guest attachment")
	}
}
