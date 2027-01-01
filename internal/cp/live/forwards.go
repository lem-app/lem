// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"slices"
	"sync"

	"github.com/lem-app/lem/internal/cp/turn"
)

// Of what the browsers of a machine's owner wait to have passed on, as much of its guests' together, and
// as much of what the owner's machines send each other: 64 connections, all an engine holds, with 100
// candidates of 640 bytes and an answer of 64 KiB each.
const ForwardedBytes = 8 << 20

// forwards is what the other ends of its connections sent for the engine and is not written yet. It is
// apart from the control plane's own messages, whose queue closes the engine's session when it is full,
// and goes after them. The owner, the guests and the machines take turns by the bytes they send, so each
// of the others costs the owner at most one message's wait; within each the connections take turns, so
// one that sends much waits for itself.
type forwards struct {
	mu       sync.Mutex
	own      line
	shared   line
	machines line
	closed   bool
	wake     chan struct{}
	// Whether c still has its other end, and is in the round it was in when it sent.
	current func(c *conn, round int) bool
}

type line struct {
	waiting []*forwarded // the next first
	bytes   int
	// Bytes sent, counted from where the others stood when it began to wait.
	had int
}

func (r *forwards) lines() [3]*line { return [3]*line{&r.own, &r.shared, &r.machines} }

type forwarded struct {
	c     *conn
	round int
	msgs  [][]byte
}

func (r *forwards) add(c *conn, round int, pool turn.Pool, msg []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	l := &r.own
	switch pool {
	case turn.Shared:
		l = &r.shared
	case turn.Machines:
		l = &r.machines
	}
	if l.bytes+len(msg) > ForwardedBytes {
		r.drop(l)
	}
	if r.closed || l.bytes+len(msg) > ForwardedBytes {
		return
	}
	i := slices.IndexFunc(l.waiting, func(x *forwarded) bool { return x.c == c && x.round == round })
	if i < 0 {
		i = len(l.waiting)
		l.waiting = append(l.waiting, &forwarded{c: c, round: round})
	}
	l.waiting[i].msgs = append(l.waiting[i].msgs, msg)
	l.bytes += len(msg)
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

// drop throws away what connections left that have ended, lost their browser or restarted.
func (r *forwards) drop(l *line) {
	l.waiting = slices.DeleteFunc(l.waiting, func(x *forwarded) bool {
		if r.current(x.c, x.round) {
			return false
		}
		for _, m := range x.msgs {
			l.bytes -= len(m)
		}
		return true
	})
}

func (r *forwards) next() []byte {
	r.mu.Lock()
	defer r.mu.Unlock()
	var l *line
	for _, x := range r.lines() {
		r.drop(x)
		if len(x.waiting) > 0 && (l == nil || x.had < l.had) {
			l = x
		}
	}
	if l == nil {
		return nil
	}
	for _, x := range r.lines() {
		if len(x.waiting) == 0 {
			x.had = l.had
		}
	}
	x := l.waiting[0]
	msg := x.msgs[0]
	x.msgs[0] = nil // the array stays until the last is sent
	x.msgs = x.msgs[1:]
	l.waiting = slices.Delete(l.waiting, 0, 1)
	if len(x.msgs) > 0 {
		l.waiting = append(l.waiting, x)
	}
	l.bytes -= len(msg)
	l.had += len(msg)
	return msg
}

// close empties it, since a session may be referred to after it ended.
func (r *forwards) close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed, r.own, r.shared, r.machines = true, line{}, line{}, line{}
}

func (h *Hub) inRound(c *conn, round int) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.conns[c.cid] == c && c.holder.to() != nil && c.round == round
}

// forward passes on what one end of c sent, and never closes the engine's session over it.
func (h *Hub) forward(a *engineSession, c *conn, msg any) {
	b, err := a.p.encode(msg)
	if err != nil {
		return
	}
	h.mu.Lock()
	round := c.round
	h.mu.Unlock()
	a.p.forwards.add(c, round, c.holder.pool(c), b)
}
