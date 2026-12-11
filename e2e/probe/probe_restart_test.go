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

//go:build e2e

package probe

import (
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol/wire"
)

// The ICE restart (ADR-0017) against the real control plane and engine:
// the page's signaling socket closes and a new one takes the connection
// back, with the same shell, its streams and its certificate; and only
// the same user's same sign-in session can take it.

// restartable is a fresh sign-in of alice (so that a test may sign it
// out), her terminal on machine b, a connection to it and the terminal
// open, with a variable set in the shell.
func restartable(t *testing.T, transport string) (*Browser, *Signal, *Conn, *Terminal, string) {
	t.Helper()
	b := NewBrowser(t, top)
	b.Login(alice)
	sig := b.Signal()
	m := world.machines["b"]
	// Labels are unique on a machine: one per test run.
	label := "icer-" + transport + "-" + strconv.FormatInt(time.Now().UnixNano()%1e9, 36)
	r, st, code := sig.Operation(m, TerminalCreate(m, label))
	if r == nil || r.State != "succeeded" || r.Target == nil {
		var e any
		if r != nil && r.Error != nil {
			e = *r.Error
		}
		t.Fatalf("terminal.create: %+v %+v (%d %s)", r, e, st, code)
	}
	id := r.Target.ID
	listed(t, b, m, id)
	c := connect(t, sig, m, id, transport)
	term, err := c.OpenTerminal(id, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	mark := "lem" + strconv.FormatInt(time.Now().UnixNano(), 36)
	if err := term.Type("export MARK=" + mark + "; echo got-$MARK\r"); err != nil {
		t.Fatal(err)
	}
	if out, err := term.Expect("got-"+mark, 20*time.Second); err != nil {
		t.Fatalf("%v\n%q", err, out)
	}
	return b, sig, c, term, mark
}

// orphan closes sig, as a network change does, and gives the control
// plane a moment to see it.
func orphan(sig *Signal) {
	sig.Close()
	time.Sleep(500 * time.Millisecond)
}

// The page's socket closes; a new one takes the connection back. The
// stream opened before the restart carries on, on the same shell; the
// path keeps its transport.
func TestICERestartKeepsTheTerminal(t *testing.T) {
	setup(t)
	for _, transport := range []string{"auto", "relay"} {
		t.Run(transport, func(t *testing.T) {
			b, sig, c, term, mark := restartable(t, transport)
			orphan(sig)
			start := time.Now()
			if err := c.Restart(b.Signal()); err != nil {
				t.Fatalf("restart: %v", err)
			}
			t.Logf("restarted in %s", time.Since(start).Round(10*time.Millisecond))
			if transport == "relay" {
				if p, err := c.Path(); err != nil || p != "relay" {
					t.Fatalf("SECURE: a relay-only connection restarted on %q (%v)", p, err)
				}
			}
			_ = term.Type("echo again-$MARK\r")
			if out, err := term.Expect("again-"+mark, 20*time.Second); err != nil {
				t.Fatalf("the stream after the restart: %v\n%q", err, out)
			}
		})
	}
}

// SECURE: another user, and another sign-in session of the same user,
// get the uniform refusal for a connection whose page's socket closed;
// the connection's own session then takes it back.
func TestICERestartOnlyForTheSameSession(t *testing.T) {
	setup(t)
	b, sig, c, term, mark := restartable(t, "auto")
	orphan(sig)

	other := NewBrowser(t, top)
	other.Login(bob)
	var refused *RestartRefused
	if err := c.Restart(other.Signal()); !errors.As(err, &refused) || refused.Code != "rejected" {
		t.Fatalf("SECURE: another user's restart: %v", err)
	}
	again := NewBrowser(t, top)
	again.Login(alice)
	if err := c.Restart(again.Signal()); !errors.As(err, &refused) || refused.Code != "rejected" {
		t.Fatalf("SECURE: another session's restart: %v", err)
	}
	if err := c.Restart(b.Signal()); err != nil {
		t.Fatalf("the own session's restart: %v", err)
	}
	_ = term.Type("echo again-$MARK\r")
	if out, err := term.Expect("again-"+mark, 20*time.Second); err != nil {
		t.Fatalf("%v\n%q", err, out)
	}
}

// SECURE: a connection whose page's socket closed still ends when its
// session signs out; no restart outlives the authority it came from.
func TestICERestartOrphanEndsAtSignOut(t *testing.T) {
	setup(t)
	b, sig, c, _, _ := restartable(t, "auto")
	orphan(sig)
	if st := b.Logout(); st != http.StatusNoContent {
		t.Fatalf("logout: %d", st)
	}
	select {
	case <-c.Dead():
	case <-time.After(10 * time.Second):
		t.Fatal("SECURE: the orphaned connection outlived sign-out by 10 s")
	}
}

// The network changes under the page: the path of its old signaling
// socket dies with no close frame and no FIN (Cut: from then on nothing
// crosses either way), so the control plane still sees the socket open.
// The page's new socket asks for the restart; the control plane pings the
// old one, hears nothing within its 2 s, closes it and takes the restart;
// the terminal carries on.
func TestICERestartTakesOverAHalfOpenSocket(t *testing.T) {
	setup(t)
	b, sig, c, term, mark := restartable(t, "auto")
	sig.Cut()
	start := time.Now()
	if err := c.Restart(b.Signal()); err != nil {
		t.Fatalf("restart past a half-open socket: %v", err)
	}
	took := time.Since(start)
	t.Logf("restarted past a half-open socket in %s (the probe's wait included)", took.Round(10*time.Millisecond))
	// The control plane cannot know the old socket is dead but by the
	// probe: the restart waited for its silence.
	if took < 2*time.Second {
		t.Fatalf("restarted in %s past a socket the control plane still saw open: no probe", took)
	}
	_ = term.Type("echo again-$MARK\r")
	if out, err := term.Expect("again-"+mark, 20*time.Second); err != nil {
		t.Fatalf("the stream after the restart: %v\n%q", err, out)
	}
}

// SECURE: a second live socket of the same sign-in session (a duplicated
// tab, say) asking for a connection whose page still answers is refused
// uniformly, and the page keeps its connection and its socket.
func TestICERestartLeavesALivePageAlone(t *testing.T) {
	setup(t)
	b, sig, c, term, mark := restartable(t, "auto")
	var refused *RestartRefused
	if err := c.Restart(b.Signal()); !errors.As(err, &refused) || refused.Code != "rejected" {
		t.Fatalf("SECURE: a twin's restart while the page answers: %v", err)
	}
	select {
	case <-sig.Closed():
		t.Fatalf("SECURE: the live page's socket was closed (%d)", sig.CloseCode())
	case <-c.Dead():
		t.Fatal("SECURE: the live page's connection ended")
	case <-time.After(time.Second):
	}
	_ = term.Type("echo still-$MARK\r")
	if out, err := term.Expect("still-"+mark, 20*time.Second); err != nil {
		t.Fatalf("%v\n%q", err, out)
	}
}

// SECURE (R11): a peer that never answers the restart's session.ping gets
// no connection.established: ICE alone never reports a restart done.
func TestICERestartNeedsThePong(t *testing.T) {
	setup(t)
	b, sig, c, _, _ := restartable(t, "auto")
	orphan(sig)
	if err := c.RestartWith(b.Signal(), RestartOpts{NoPong: true, Quiet: 5 * time.Second}); err != nil {
		t.Fatalf("SECURE: %v", err)
	}
}

// SECURE (R3): a restart's answer carrying another certificate's
// fingerprint ends the connection on the host.
func TestICERestartAnswerMustCarryTheCertificate(t *testing.T) {
	setup(t)
	b, sig, c, _, _ := restartable(t, "auto")
	orphan(sig)
	other := "a=fingerprint:sha-256 " + strings.Repeat("AB:", 31) + "AB"
	err := c.RestartWith(b.Signal(), RestartOpts{MangleAnswer: func(sdp string) string { return fpLine.ReplaceAllString(sdp, other) }})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-c.HostClosed():
		if r := c.Reason(); r != "lease" {
			t.Fatalf("closed %q", r)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("SECURE: a restart answer with another fingerprint did not end the connection")
	}
}

var fpLine = regexp.MustCompile(`a=fingerprint:sha-256 [0-9A-Fa-f:]+`)

// SECURE (R5, R10): a guest's connection whose socket is gone ends when the
// owner revokes the share, and no restart takes it back.
func TestICERestartOrphanEndsWithItsShare(t *testing.T) {
	setup(t)
	owner := NewBrowser(t, top)
	owner.Login(alice)
	guest := NewBrowser(t, top)
	guest.Login(bob)
	osig := owner.Signal()
	m := world.machines["b"]
	id := createTerminal(t, osig, m, "icer-share-"+strconv.FormatInt(time.Now().UnixNano()%1e9, 36))
	st, code, created := owner.Invite(wire.ShareCreateRequest{MachineID: m, Resource: id, Role: RoleViewer})
	if st != http.StatusCreated {
		t.Fatalf("invite: %d %s", st, code)
	}
	accept(t, guest, wire.InvitationRequest{Token: created.Token})
	owner.StepUp()
	shown, ok := Find(owner.Shares(), created.Share.ID)
	if !ok {
		t.Fatal("the share is not listed")
	}
	if st, code, s := owner.Confirm(shown.ID, Terms(shown)); st != http.StatusOK || s.State != "active" {
		t.Fatalf("confirm: %d %s %+v", st, code, s)
	}
	gsig := guest.Signal()
	gc, err := gsig.Connect(m, id, ConnOpts{ShareID: shown.ID})
	if err != nil {
		t.Fatalf("guest connection: %v", err)
	}
	orphan(gsig)
	if st, code := owner.EndShare(shown.ID, "revoke"); st != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", st, code)
	}
	select {
	case <-gc.Dead():
	case <-time.After(15 * time.Second):
		t.Fatal("SECURE: the orphaned guest connection outlived the share's revocation")
	}
	var refused *RestartRefused
	if err := gc.Restart(guest.Signal()); err != nil && !errors.As(err, &refused) && !strings.Contains(err.Error(), "ended") {
		t.Fatalf("restart after the revocation: %v", err)
	} else if err == nil {
		t.Fatal("SECURE: a revoked share's connection was restarted")
	}
}
