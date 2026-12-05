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

package tmux

import (
	"context"
	"sync"
	"time"
)

// A control client is not whole while it identifies. tmux 3.2 to 3.6 mark
// it a control client (CLIENT_CONTROL) at its first identify message and
// give it its control state (control_start) at its last; the messages
// carrying its stdin and stdout descriptors end a read each, so the
// server runs its loop at least twice in between. A notification it sends
// every control client in that time (control-notify.c checks the flag
// only) dereferences the client's NULL control state: SIGSEGV, and every
// session goes with the server. tmux issue 4980, fixed in 3.7. Measured on
// 3.3a: a watch that starts while the engine creates the next terminal
// (%sessions-changed) took the server within a few rounds, as in the e2e
// probe of 2026-12-05; so did one starting as another terminal's attach
// client left (%client-detached).
//
// The notifications that reach every control client, session or none:
// %sessions-changed (new-session, kill-session, a session's last window
// closing), %client-detached (any attached client leaving, the engine's
// own included), %pane-mode-changed (Scroll's copy mode), and
// %window-pane-changed, %session-window-changed and %session-renamed. So
// a watch's start holds notifyFence exclusively from before its client
// runs until the client has written its first line, which tmux can only
// do once the client is whole. The engine's tmux commands that notify
// hold it shared while they run: tmux sends a command's notifications
// before it replies, so a command that has returned is past.
//
// A client leaves after the engine's part is done: a killed session's
// clients once tmux has told them to go, an attach client once the engine
// has hung up on it. So the engine counts the clients it runs (the attach
// clients, through provider.ClientFence, and the watches' own), and marks
// one leaving under the shared hold, before it is hung up on or its
// session killed; a start waits until each client marked leaving has gone
// (its process has exited; a watch's client, its stdout has ended, which
// is once the server has let it go). The server sees a client's process
// end at its next read, which may be after the start's first message; so
// when a client has gone since the last start, the start first runs a
// tmux command, which takes the server several reads, the first of which
// sees the end, and whose reply comes after that end's notification.
//
// What the engine cannot fence is the user's own tmux, inside a terminal:
// a key that enters copy mode or changes the pane or the window, a detach,
// a split pane's shell exiting, a tmux command run in a pane, a shell that
// ends its terminal. Each is a hit only within the few tens of
// microseconds a copy client identifies.
type notifyFence struct {
	// mu: shared for a notifying command, and for marking a client
	// leaving; exclusive for a copy client's start.
	mu sync.RWMutex

	cmu     sync.Mutex
	clients map[string]map[*fenceClient]struct{} // live, by terminal id
	// leaving is the clients marked leaving and not yet gone; changed is
	// closed (and replaced) when one goes.
	leaving map[*fenceClient]struct{}
	changed chan struct{}
	// left: a client has gone since the last start's barrier.
	left bool
}

// fenceClient is one tmux client the engine runs.
type fenceClient struct {
	f    *notifyFence
	id   string
	once sync.Once
	// leaveBy bounds the wait for it once marked leaving (zero: not
	// marked); under f.cmu.
	leaveBy time.Time
	gone    bool
}

const (
	// fenceLeaveWait bounds how long a start waits for a client marked
	// leaving to go.
	fenceLeaveWait = 3 * time.Second
	// fenceIdentifyWait bounds how long a start keeps the others out for
	// its client's first line.
	fenceIdentifyWait = 3 * time.Second
	// fenceBarrierWait bounds the start's tmux command.
	fenceBarrierWait = 2 * time.Second
)

// action brackets one engine tmux command that makes tmux notify every
// control client; done is called once it has returned.
func (f *notifyFence) action() (done func()) {
	f.mu.RLock()
	var once sync.Once
	return func() { once.Do(f.mu.RUnlock) }
}

// client counts a tmux client of terminal id the engine starts; its gone
// is called once it has exited.
func (f *notifyFence) client(id string) *fenceClient {
	c := &fenceClient{f: f, id: id}
	f.cmu.Lock()
	if f.clients == nil {
		f.clients = map[string]map[*fenceClient]struct{}{}
	}
	if f.clients[id] == nil {
		f.clients[id] = map[*fenceClient]struct{}{}
	}
	f.clients[id][c] = struct{}{}
	f.cmu.Unlock()
	return c
}

// markLocked marks c leaving; f.cmu is held.
func (f *notifyFence) markLocked(c *fenceClient) {
	if c.gone || !c.leaveBy.IsZero() {
		return
	}
	c.leaveBy = time.Now().Add(fenceLeaveWait)
	if f.leaving == nil {
		f.leaving = map[*fenceClient]struct{}{}
	}
	f.leaving[c] = struct{}{}
}

// leave marks c leaving, before the engine hangs up on it. It waits for a
// start in progress to be whole.
func (c *fenceClient) leave() {
	f := c.f
	f.mu.RLock()
	f.cmu.Lock()
	f.markLocked(c)
	f.cmu.Unlock()
	f.mu.RUnlock()
}

// markTerminal marks every client of terminal id leaving: its session is
// about to be killed. The caller holds an action.
func (f *notifyFence) markTerminal(id string) {
	f.cmu.Lock()
	for c := range f.clients[id] {
		f.markLocked(c)
	}
	f.cmu.Unlock()
}

// goneNow is c's end: its process has exited (a watch's client: its
// stdout has ended). Once only.
func (c *fenceClient) goneNow() {
	c.once.Do(func() {
		f := c.f
		f.cmu.Lock()
		c.gone = true
		delete(f.clients[c.id], c)
		if len(f.clients[c.id]) == 0 {
			delete(f.clients, c.id)
		}
		f.left = true
		if _, ok := f.leaving[c]; ok {
			delete(f.leaving, c)
			if f.changed != nil {
				close(f.changed)
				f.changed = nil
			}
		}
		f.cmu.Unlock()
	})
}

// starting takes the fence exclusively for a copy client's start, once no
// client marked leaving is still there (fenceLeaveWait at most each), and
// runs barrier first if a client has gone since the last start; release
// is called once the client is whole (or gone).
func (f *notifyFence) starting(barrier func()) (release func()) {
	for {
		f.mu.Lock()
		f.cmu.Lock()
		now := time.Now()
		var wait time.Duration
		for c := range f.leaving {
			if rest := c.leaveBy.Sub(now); rest <= 0 {
				delete(f.leaving, c) // gone too long: given up on
			} else if wait == 0 || rest < wait {
				wait = rest
			}
		}
		if wait == 0 {
			left := f.left
			f.left = false
			f.cmu.Unlock()
			if left && barrier != nil {
				barrier()
			}
			break
		}
		if f.changed == nil {
			f.changed = make(chan struct{})
		}
		ch := f.changed
		f.cmu.Unlock()
		f.mu.Unlock()
		t := time.NewTimer(wait)
		select {
		case <-ch:
		case <-t.C:
		}
		t.Stop()
	}
	var once sync.Once
	return func() { once.Do(f.mu.Unlock) }
}

// barrier is the start's tmux command after a client has gone: any reply
// will do (an error too), so the server has read the end of every client
// gone before it.
func (p *Provider) barrier() {
	ctx, cancel := context.WithTimeout(context.Background(), fenceBarrierWait)
	defer cancel()
	_, _ = p.cfg.Runner.Run(ctx, "list-sessions", "-F", "#{session_id}")
}

// Client implements provider.ClientFence: the engine starts an attach
// client of terminal id; leaving is called before it hangs up on it, and
// gone once it has exited.
func (p *Provider) Client(id string) (leaving, gone func()) {
	c := p.fence.client(id)
	return c.leave, c.goneNow
}
