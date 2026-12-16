// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A frame shows one notice at a time and, of those that wait, keeps the last. So that a guest
// who can type cannot have "can type" put aside by something else it causes, a frame is sent
// one notice in the time it shows one, and that one says who can type first.
func TestWhoCanTypeIsNeverPutAsideByAnotherNotice(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	const every = 1500 * time.Millisecond
	e.m.hooks.noticeEvery = every
	id := e.createTerminal("t")
	typist := protocol.Principal{Issuer: owner.Issuer, Subject: "u_typist", Tenant: owner.Tenant}
	if e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "Ada").State != resource.OpSucceeded ||
		e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	own := collect(e.attachAt(id, provider.AttachControl, 80, 24))
	// When each notice came.
	var at []time.Time
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(2 * time.Millisecond):
			}
			if n := len(own.notices()); n > len(at) {
				own.mu.Lock()
				for len(at) < n {
					at = append(at, time.Now())
				}
				own.mu.Unlock()
			}
		}
	}()
	// The frame is showing a notice: a viewer came.
	e.guestAttach(id, shrA, guest, provider.AttachView)
	if !eventually(10*time.Second, func() bool { return len(own.notices()) == 1 }) {
		t.Fatal("the owner was not told of the viewer")
	}
	// Now the guest who can type comes, and has the terminal sized away from the owner's
	// frame, which the owner's frame is told as well.
	g := e.guestAttach(id, shrB, typist, provider.AttachControl)
	g.Resize(100, 30)
	if !eventually(10*time.Second, func() bool {
		return own.noticed(wire.NoticeJoinedTyping) == 1 && own.noticed(wire.NoticeSizeOff) == 1
	}) {
		t.Fatalf("the owner was told %v", own.notices())
	}
	ns := own.notices()
	own.mu.Lock()
	defer own.mu.Unlock()
	for i := 1; i < len(ns) && i < len(at); i++ {
		if d := at[i].Sub(at[i-1]); d < every-200*time.Millisecond {
			t.Errorf("notice %d (%v) came %v after the one before it: the frame would still be showing that, and keep only the last that waits", i, ns[i], d)
		}
	}
	for _, items := range ns {
		for i, it := range items {
			if it.Kind == wire.NoticeJoinedTyping && i != 0 {
				t.Errorf("who can type is not first in its notice: %v", items)
			}
		}
	}
}

func (e *env) fill(id string) {
	e.t.Helper()
	s, _ := e.attach(id)
	c := collect(s)
	_, _ = s.Write([]byte("head -c 3000000 /dev/zero | tr '\\0' x | fold -w 150; echo filled-$((6*7))\r"))
	if !eventually(60*time.Second, func() bool { return c.has("filled-42") }) {
		e.t.Fatal("the terminal was not filled")
	}
	_ = s.Close()
	<-c.eof
}

// A snapshot is held whole for a browser that takes it. One that takes none of it has its
// attachment ended, and what was held for it let go.
func TestSnapshotIsNotHeldForABrowserThatTakesNone(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.snapshotStall = 700 * time.Millisecond
	id := e.createTerminal("t")
	e.fill(id)
	s := e.attachAt(id, provider.AttachControl, 80, 24)
	// Nothing reads it.
	select {
	case <-s.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("an attachment whose browser took nothing of its snapshot was kept")
	}
	if !eventually(5*time.Second, func() bool {
		e.m.tsMu.Lock()
		defer e.m.tsMu.Unlock()
		return e.m.snapHeld == 0
	}) {
		t.Fatal("the snapshot is still counted as held")
	}
	waitClients(t, e, id, 0, 5*time.Second)
}

// The snapshots held for browsers at once are bounded: the attachment whose snapshot would
// pass the bound ends, and the one already being fed goes on.
func TestSnapshotsHeldAtOnceAreBounded(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.snapshotStall = 20 * time.Second
	e.m.hooks.snapshotBudget = 1 << 20
	id := e.createTerminal("t")
	e.fill(id)
	first := e.attachAt(id, provider.AttachView, 80, 24)
	if !eventually(5*time.Second, func() bool {
		e.m.tsMu.Lock()
		defer e.m.tsMu.Unlock()
		return e.m.snapHeld > 1<<20
	}) {
		t.Fatal("the terminal's snapshot is smaller than the test needs")
	}
	second := e.attachAt(id, provider.AttachView, 80, 24)
	select {
	case <-second.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("a second snapshot was held past the bound")
	}
	select {
	case <-first.Done():
		t.Fatal("the attachment already being fed was ended")
	default:
	}
}

// An attachment that ended while it was taking a new subscription for its size keeps none:
// nothing can be typed through a subscription of an attachment that is over.
func TestEndedAttachmentKeepsNoNewSubscription(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	other := e.attachAt(id, provider.AttachControl, 80, 24)
	collect(other)
	s := e.attachAt(id, provider.AttachControl, 80, 24)
	c := collect(s)
	if !eventually(10*time.Second, func() bool { return c.snapshots() == 1 }) {
		t.Fatal("no snapshot")
	}
	waitClients(t, e, id, 2, 5*time.Second)
	// The attachment's reader has ended it, while a key typed in a frame drawn at another
	// size had it asking for its size and a subscription to be drawn again with: the size
	// was taken, and the new subscription is made after the end.
	s.mu.Lock()
	sub := s.sub
	s.mu.Unlock()
	_ = sub.Close()
	<-c.eof
	nt, err := e.m.terminals.(subscriber).Type(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	s.typ, s.asked, s.misdrawn = nt, [2]uint16{80, 24}, true
	s.mu.Unlock()
	// The reader closed the subscription it knew; this one stands for it here.
	defer nt.Close()
	s.imu.Lock()
	s.reassert(true)
	s.imu.Unlock()
	s.mu.Lock()
	next := s.next
	s.mu.Unlock()
	if next != nil {
		t.Fatal("an attachment that is over holds a new subscription")
	}
	_ = nt.Close()
	waitClients(t, e, id, 1, 5*time.Second)
}

// A size the holder did not take is asked for once: keys typed after it do not each wait for
// it again.
func TestRefusedSizeDoesNotHoldInput(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	s := e.attachAt(id, provider.AttachControl, 80, 24)
	c := collect(s)
	if !eventually(10*time.Second, func() bool { return c.snapshots() == 1 }) {
		t.Fatal("no snapshot")
	}
	s.mu.Lock()
	s.asked, s.misdrawn, s.refused = [2]uint16{100, 30}, true, [2]uint16{100, 30}
	s.mu.Unlock()
	began := time.Now()
	for range 5 {
		if _, err := s.Write([]byte("x")); err != nil {
			t.Fatal(err)
		}
	}
	if d := time.Since(began); d > time.Second {
		t.Fatalf("five keys took %v behind a size the holder had refused", d)
	}
	if got := e.size(id); got != [2]uint16{80, 24} {
		t.Fatalf("the refused size was asked for again and taken: %v", got)
	}
}

// A frame just opened is the window in use: the terminal takes its size though another was
// typed in a moment ago, and its first snapshot is of the terminal at that size. A frame that
// only resizes does not take it back. Opening frames in a loop gains no more than one size in
// a turn.
func TestOpeningAFrameSizesTheTerminal(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.hooks.reassertGap = time.Hour
	id := e.createTerminal("t")
	first := e.attachAt(id, provider.AttachControl, 80, 24)
	c := collect(first)
	_, _ = first.Write([]byte("echo first-$((6*7))\r"))
	if !eventually(10*time.Second, func() bool { return c.has("first-42") }) {
		t.Fatal("the shell never answered")
	}
	second := e.attachAt(id, provider.AttachControl, 100, 30)
	collect(second)
	if cols, rows := second.Size(); cols != 100 || rows != 30 || e.size(id) != [2]uint16{100, 30} {
		t.Fatalf("a frame opened at 100x30 is shown the terminal at %dx%d; it is at %v", cols, rows, e.size(id))
	}
	first.Resize(70, 20)
	third := e.attachAt(id, provider.AttachControl, 60, 20)
	collect(third)
	time.Sleep(300 * time.Millisecond)
	if got := e.size(id); got != [2]uint16{100, 30} {
		t.Fatalf("the size was taken over twice in one turn: %v", got)
	}
}
