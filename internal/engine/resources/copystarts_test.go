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
	"os"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// The tmux server outlives program-copy clients starting while the engine
// creates and stops terminals and attachments come and go. tmux 3.2 to
// 3.6 dereference a NULL control_state (SIGSEGV, every session lost) when
// a notification for all control clients (%sessions-changed for
// new-session or kill-session, %client-detached when any attached client
// leaves, and others) is written while a control client is between its
// first identify message and its last (tmux issue 4980, fixed in 3.7).
// Each round does what the e2e probe's quota test does (create a
// terminal, attach to it at once, which starts its copy watch, and create
// the next), and, at the same time, stops the two oldest terminals (their attach
// and copy clients leave) and closes and reopens another attachment.
// Opt-in (LEM_COPY_START_STRESS=<rounds>): a round takes about 0.1 s.
func TestTerminalProgramCopyStartsStress(t *testing.T) {
	n, _ := strconv.Atoi(os.Getenv("LEM_COPY_START_STRESS"))
	if n <= 0 {
		t.Skip("LEM_COPY_START_STRESS=<rounds> runs it")
	}
	e := newEnv(t)
	// Each round creates two terminals; a stopped one stays a resource.
	e.maxRes = 2*n + 10
	e.restart()
	type att struct {
		id string
		s  *attach.Stream
		l  *fakeLease
	}
	var mu sync.Mutex
	var live []att
	// LEM_COPY_START_STRESS_COPIES=off: no attachment takes copies, so no
	// control client is ever started (the control arm).
	copies := os.Getenv("LEM_COPY_START_STRESS_COPIES") != "off"
	open := func(id string) {
		l := e.lease(trm(id), protocol.ActTerminalAttach)
		s, err := e.m.openTerminalCopies(context.Background(), l, trm(id), provider.AttachControl, 80, 24, copies)
		if err != nil {
			t.Errorf("attach %s: %v", id, err)
			return
		}
		collect(s)
		mu.Lock()
		live = append(live, att{id, s, l})
		mu.Unlock()
	}
	base := e.createTerminal("base")
	open(base)
	live = nil
	alive := func(i int, what string) {
		t.Helper()
		if _, err := e.srv.Run("has-session", "-t", "=lem-"+base); err != nil {
			time.Sleep(100 * time.Millisecond)
			t.Fatalf("SECURE: round %d (%s): the tmux server is gone (%s): %v", i, what, e.srv.Exited(), err)
		}
	}
	for i := range n {
		var wg sync.WaitGroup
		// Create and attach (the watch starts), then create the next.
		wg.Add(1)
		go func() {
			defer wg.Done()
			open(e.createTerminal("r" + strconv.Itoa(i)))
			open(e.createTerminal("s" + strconv.Itoa(i)))
		}()
		mu.Lock()
		var stops []att
		var cycle *att
		if len(live) > 6 {
			// Two stopped, one cycled, two created: live stays at about 7.
			stops, cycle = []att{live[0], live[1]}, &live[2]
			live = live[3:]
		}
		mu.Unlock()
		for _, stop := range stops {
			wg.Add(1)
			go func() {
				// Stop: the session's attach and copy clients leave.
				defer wg.Done()
				if o := e.op(randomID(), resource.OpTerminalStop, trm(stop.id), `{}`); o.State != resource.OpSucceeded {
					t.Errorf("round %d: terminal.stop: %+v %v", i, o, o.Error)
				}
				stop.l.end()
				_ = stop.s.Close()
			}()
		}
		if cycle != nil {
			wg.Add(1)
			go func() {
				// An attachment closes (its attach client leaves, and the
				// watch ends) and another opens (a new watch starts).
				defer wg.Done()
				cycle.l.end()
				_ = cycle.s.Close()
				open(cycle.id)
			}()
		}
		wg.Wait()
		alive(i, "round")
		if t.Failed() {
			return
		}
	}
	mu.Lock()
	for _, a := range live {
		a.l.end()
		_ = a.s.Close()
	}
	mu.Unlock()
	t.Logf("%d rounds of terminals created, attached, stopped and attachments cycled, with copy watches starting and ending: the tmux server lived (copies %v)", n, copies)
}

// fenceRec records the engine's calls to the provider's ClientFence.
type fenceRec struct {
	*tmux.Provider
	mu     sync.Mutex
	events []string
}

func (f *fenceRec) add(ev string) { f.mu.Lock(); f.events = append(f.events, ev); f.mu.Unlock() }

func (f *fenceRec) Client(id string) (leaving, gone func()) {
	f.add("client")
	l, g := f.Provider.Client(id)
	return func() { f.add("leaving"); l() }, func() { f.add("gone"); g() }
}

func (f *fenceRec) got() []string { f.mu.Lock(); defer f.mu.Unlock(); return slices.Clone(f.events) }

func (f *fenceRec) reset() { f.mu.Lock(); f.events = nil; f.mu.Unlock() }

// SECURE: every attach client the engine starts is counted by the
// provider's ClientFence: marked leaving before Close hangs up on it, and
// gone once it has exited, by itself too (its terminal stopped), so no
// copy watch's client starts while one leaves (tmux 3.2 to 3.6 crash).
func TestAttachClientsAreFenced(t *testing.T) {
	e := newEnv(t)
	rec := &fenceRec{Provider: e.m.terminals.(*tmux.Provider)}
	e.m.terminals = rec
	id := e.createTerminal("a")
	attachOne := func() (*attach.Stream, *fakeLease) {
		l := e.lease(trm(id), protocol.ActTerminalAttach)
		s, err := e.m.openTerminalCopies(context.Background(), l, trm(id), provider.AttachControl, 80, 24, false)
		if err != nil {
			t.Fatal(err)
		}
		collect(s)
		return s, l
	}
	s, l := attachOne()
	l.end()
	_ = s.Close()
	if got, want := rec.got(), []string{"client", "leaving", "gone"}; !slices.Equal(got, want) {
		t.Fatalf("SECURE: fence calls %q at a close; want %q", got, want)
	}

	rec.reset()
	s, l = attachOne()
	if o := e.op(randomID(), resource.OpTerminalStop, trm(id), `{}`); o.State != resource.OpSucceeded {
		t.Fatalf("terminal.stop: %+v %v", o, o.Error)
	}
	deadline := time.Now().Add(5 * time.Second)
	for !slices.Contains(rec.got(), "gone") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	// The engine ends the stopped terminal's attachments too: a leaving
	// may follow, after gone.
	if got, want := rec.got(), []string{"client", "gone"}; len(got) < 2 || !slices.Equal(got[:2], want) {
		t.Fatalf("SECURE: fence calls %q after a stop; want %q first", got, want)
	}
	l.end()
	_ = s.Close()
}
