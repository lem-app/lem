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

	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// Terminal stage 1a (term.js, Flow control): a frame grants output credit
// back only as xterm parses, so a hidden or slow frame stops reading its
// attachment, and the engine's pump stops reading that attachment's PTY.
// Real tmux: a viewer whose attachment is never read (a stream out of
// credit) stalls neither the shell nor the owner. The owner sees a flood
// through to its end, ^C interrupts an endless one at once, and the
// stalled viewer, read again, is redrawn up to date.
func TestTerminalStalledViewerStallsNoOne(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	a := e.createTerminal("a")
	sa := tmux.SessionName(a)
	own, _ := e.attach(a)
	defer own.Close()
	out := collect(own)
	if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 1 }) {
		t.Fatal("the owner never attached")
	}
	if e.grantShare(shrA, a, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	v, err := e.m.openTerminal(context.Background(), e.guestLease(guest, shrA, trm(a), protocol.ActTerminalView), trm(a), provider.AttachView, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	// The viewer is never read until the end: its PTY fills, and its tmux
	// client blocks writing to it.
	if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 2 }) {
		t.Fatal("the viewer never attached")
	}

	// A finite flood, far past what a PTY and a tmux client buffer, then a
	// mark the command line itself does not show.
	if _, err := own.Write([]byte("yes flood | head -n 300000; echo MARK-$((6*7))\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(60*time.Second, func() bool { return out.has("MARK-42") }) {
		t.Fatal("the owner never saw the flood end while a viewer was stalled")
	}

	// An endless one, and ^C: the shell gets it at once.
	if _, err := own.Write([]byte("yes endless\r")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second)
	start := time.Now()
	if _, err := own.Write([]byte("\x03")); err != nil {
		t.Fatal(err)
	}
	if _, err := own.Write([]byte("echo STOP-$((2+3))\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(15*time.Second, func() bool { return out.has("STOP-5") }) {
		t.Fatal("^C never stopped the endless flood while a viewer was stalled")
	}
	t.Logf("^C to the shell's next command, a viewer stalled: %v", time.Since(start))

	// The viewer, read again, is redrawn as the screen is now.
	seen := collect(v)
	if !tmuxtest.Eventually(15*time.Second, func() bool { return seen.has("STOP-5") }) {
		t.Fatal("the stalled viewer, read again, never caught up")
	}
}
