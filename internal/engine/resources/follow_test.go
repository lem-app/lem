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
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// sizes records what a view attachment tells of each size it follows
// (WatchSize: the host's tag 7).
type sizes struct {
	mu  sync.Mutex
	got [][2]uint16
}

func (z *sizes) add(c, r uint16) {
	z.mu.Lock()
	z.got = append(z.got, [2]uint16{c, r})
	z.mu.Unlock()
}

func (z *sizes) list() [][2]uint16 {
	z.mu.Lock()
	defer z.mu.Unlock()
	return append([][2]uint16(nil), z.got...)
}

func (z *sizes) last() [2]uint16 {
	l := z.list()
	if len(l) == 0 {
		return [2]uint16{}
	}
	return l[len(l)-1]
}

// SECURE (ADR-0010 §16 item 18, real tmux): a view attachment follows the
// owner's window. The owner resizes; the viewer's PTY and its tmux client
// take the new size, the frame told first; the viewer's own resize and
// input (a hostile frame answering the size) change nothing; a burst of
// resizes reaches the viewer as a few sizes, the last one last; and once
// the owner leaves, the viewer alone keeps the window at the owner's last
// size. Planted (noViewFollow, the control removed): the viewer keeps the
// size it opened at, and alone sizes the owner's window back to it.
func TestS06ViewerFollowsOwnerSize(t *testing.T) {
	for _, follow := range []bool{true, false} {
		name := "follows"
		if !follow {
			name = "planted: no follow"
		}
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			e.m.hooks.noViewFollow = !follow
			a := e.createTerminal("a")
			sa := tmux.SessionName(a)
			winSize := func() string {
				return strings.TrimSpace(e.srv.Must(t, "display-message", "-p", "-t", "="+sa+":", "#{window_width}x#{window_height}"))
			}
			viewerSize := func() string {
				out := e.srv.Must(t, "list-clients", "-t", "="+sa, "-F", "#{client_readonly} #{client_width}x#{client_height}")
				for _, l := range strings.Split(strings.TrimSpace(out), "\n") {
					if s, ok := strings.CutPrefix(l, "1 "); ok {
						return s
					}
				}
				return ""
			}
			own, _ := e.attach(a)
			defer own.Close()
			go func() { _, _ = drain(own) }()
			if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 1 }) {
				t.Fatal("the owner never attached")
			}
			own.Resize(97, 31)
			if !tmuxtest.Eventually(5*time.Second, func() bool { return winSize() == "97x31" }) {
				t.Fatalf("the owner's size never applied: %s", winSize())
			}
			if e.grantShare(shrA, a, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
				t.Fatal("share.grant")
			}
			v, err := e.m.openTerminal(context.Background(), e.guestLease(guest, shrA, trm(a), protocol.ActTerminalView), trm(a), provider.AttachView, 200, 60)
			if err != nil {
				t.Fatal(err)
			}
			defer v.Close()
			var told sizes
			if c, r := v.WatchSize(told.add); c != 97 || r != 31 {
				t.Fatalf("opened at %dx%d", c, r)
			}
			go func() { _, _ = drain(v) }()
			if !tmuxtest.Eventually(5*time.Second, func() bool { return viewerSize() == "97x31" }) {
				t.Fatalf("the viewer's client: %q", viewerSize())
			}

			own.Resize(120, 40)
			if !tmuxtest.Eventually(5*time.Second, func() bool { return winSize() == "120x40" }) {
				t.Fatalf("the owner's resize never applied: %s", winSize())
			}
			if !follow {
				time.Sleep(time.Second)
				if c, r := v.Size(); c != 97 || r != 31 || len(told.list()) != 0 {
					t.Fatalf("planted: the viewer followed (%dx%d, told %v)", c, r, told.list())
				}
				// The residual the control removes: the owner leaves, and
				// the viewer alone sizes the window back to its own.
				_ = own.Close()
				if !tmuxtest.Eventually(5*time.Second, func() bool { return winSize() == "97x31" }) {
					t.Fatalf("planted: a viewer alone at its old size left the window at %s; the control's premise does not hold", winSize())
				}
				return
			}
			if !tmuxtest.Eventually(3*time.Second, func() bool {
				c, r := v.Size()
				return c == 120 && r == 40 && viewerSize() == "120x40" && told.last() == [2]uint16{120, 40}
			}) {
				c, r := v.Size()
				t.Fatalf("SECURE: the viewer did not follow: PTY %dx%d, client %q, told %v", c, r, viewerSize(), told.list())
			}

			// A hostile frame answering the size: its resize and input are
			// dropped (the host drops them first; this is the layer below).
			v.Resize(30, 10)
			_, _ = v.Write([]byte("x\r"))
			time.Sleep(600 * time.Millisecond)
			if got := winSize(); got != "120x40" {
				t.Fatalf("SECURE: a viewer's resize changed the window to %s", got)
			}

			// A burst: 60 sizes as fast as the owner's PTY takes them.
			before := len(told.list())
			start := time.Now()
			for i := range 60 {
				own.Resize(uint16(100+i%7), uint16(30+i%5))
			}
			own.Resize(101, 33)
			burst := time.Since(start)
			if !tmuxtest.Eventually(5*time.Second, func() bool { return told.last() == [2]uint16{101, 33} }) {
				t.Fatalf("the last size never reached the viewer: %v", told.list())
			}
			time.Sleep(time.Second)
			// One size a poll at most, and the last one last.
			if n, most := len(told.list())-before, int((burst+2*time.Second)/viewFollowEvery)+1; n > most {
				t.Fatalf("SECURE: %d sizes for a burst of 61 (at most %d)", n, most)
			}
			if c, r := v.Size(); c != 101 || r != 33 || told.last() != [2]uint16{101, 33} {
				t.Fatalf("after the burst: PTY %dx%d, last told %v", c, r, told.last())
			}

			// The owner leaves: the viewer alone keeps the window as it was.
			_ = own.Close()
			if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 1 }) {
				t.Fatal("the owner never left")
			}
			time.Sleep(time.Second)
			if got := winSize(); got != "101x33" {
				t.Fatalf("SECURE: a viewer alone sized the window to %s, the owner left it at 101x33", got)
			}
		})
	}
}

// Follow on its own: coalesced while the frame is slow (the sink blocks,
// as a stream out of credit does), the last size last; ignored on a
// control attachment and out of 2..1000.
func TestFollowCoalesces(t *testing.T) {
	e := newEnv(t)
	e.m.hooks.noViewFollow = true // only this test's Follow calls
	a := e.createTerminal("a")
	own, _ := e.attach(a)
	defer own.Close()
	go func() { _, _ = drain(own) }()
	own.Follow(50, 20)
	if c, r := own.Size(); c != 80 || r != 24 {
		t.Fatalf("a control attachment followed: %dx%d", c, r)
	}
	if e.grantShare(shrA, a, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	v, err := e.m.openTerminal(context.Background(), e.guestLease(guest, shrA, trm(a), protocol.ActTerminalView), trm(a), provider.AttachView, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	go func() { _, _ = drain(v) }()
	gate := make(chan struct{})
	var told sizes
	v.WatchSize(func(c, r uint16) {
		told.add(c, r)
		<-gate
	})
	v.Follow(1, 24)
	v.Follow(80, 1001)
	time.Sleep(100 * time.Millisecond)
	if len(told.list()) != 0 {
		t.Fatalf("out of range followed: %v", told.list())
	}
	for i := range 1000 {
		v.Follow(uint16(60+i%50), 30)
	}
	v.Follow(91, 29)
	time.Sleep(100 * time.Millisecond)
	close(gate)
	if !tmuxtest.Eventually(3*time.Second, func() bool { return told.last() == [2]uint16{91, 29} }) {
		t.Fatalf("last size: %v", told.list())
	}
	if n := len(told.list()); n > 2 {
		t.Fatalf("%d sizes told for 1001 asked while the frame was slow", n)
	}
	if c, r := v.Size(); c != 91 || r != 29 {
		t.Fatalf("PTY %dx%d", c, r)
	}
}

// blockedSizer is a ViewSize that waits for its context: a tmux that does
// not answer.
type blockedSizer struct {
	mu      sync.Mutex
	entered chan struct{}
	calls   int
	active  int
}

func (b *blockedSizer) ViewSize(ctx context.Context, _ string) (uint16, uint16, error) {
	b.mu.Lock()
	b.calls++
	b.active++
	if b.calls == 1 {
		close(b.entered)
	}
	b.mu.Unlock()
	<-ctx.Done()
	b.mu.Lock()
	b.active--
	b.mu.Unlock()
	return 0, 0, ctx.Err()
}

func (b *blockedSizer) state() (int, int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.calls, b.active
}

// Close stops the size followers and waits for them (the security review's
// I3): a follower's tmux call in flight is cancelled and returns before
// Close does, none runs after, and none starts once Close began.
func TestCloseStopsViewFollowers(t *testing.T) {
	e := newEnv(t)
	vs := &blockedSizer{entered: make(chan struct{})}
	const id = "trm_closefollowtest0000000"
	e.m.viewMu.Lock()
	e.m.viewTerms[id] = map[*attach.Stream]struct{}{nil: {}}
	e.m.goViewLocked(func() { e.m.followViews(vs, id, 5*time.Millisecond) })
	e.m.viewMu.Unlock()
	select {
	case <-vs.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the follower never asked for the size")
	}
	start := time.Now()
	e.m.Close()
	if took := time.Since(start); took >= viewFollowTimeout {
		t.Fatalf("Close waited out the size call (%v) instead of cancelling it", took)
	}
	calls, active := vs.state()
	if active != 0 {
		t.Fatalf("a size call was still running after Close returned")
	}
	time.Sleep(50 * time.Millisecond)
	if c, _ := vs.state(); c != calls {
		t.Fatalf("the follower asked again after Close: %d calls, %d at Close", c, calls)
	}
	// None starts after Close.
	e.m.addView("trm_closefollowtest0000001", nil)
	e.m.viewMu.Lock()
	n := len(e.m.viewTerms["trm_closefollowtest0000001"])
	e.m.viewMu.Unlock()
	if n != 0 {
		t.Fatal("a view registered for following after Close")
	}
}
