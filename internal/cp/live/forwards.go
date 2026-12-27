// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/cp/turn"
)

const (
	// Of what the browsers of a machine's owner wait to have passed on, and as much of its guests'
	// together: 64 connections, all an engine holds, with 100 candidates of 640 bytes and an answer
	// of 64 KiB each.
	ForwardedBytes = 8 << 20
	// Two IPv6 addresses, the longest foundation and ufrag RFC 8839 allows and the extensions browsers
	// add come to under 500.
	MaxCandidateBytes = 512
)

// A browser's candidate as RFC 8839 writes it. The values of extensions could be any visible
// character there; those in use need no more than these.
var candidateLine = regexp.MustCompile(`^candidate:[A-Za-z0-9+/]{1,32} [0-9]{1,3} [A-Za-z0-9-]{1,16} [0-9]{1,10} ` +
	`[A-Za-z0-9.:-]{1,253} [0-9]{1,5} typ [a-z]{1,16}( [A-Za-z0-9+/.:_-]+)*$`)

func isCandidate(s string) bool {
	return s == "" || len(s) <= MaxCandidateBytes && candidateLine.MatchString(s)
}

// forwards is what browsers sent for the engine and is not written yet. It is apart from the control
// plane's own messages, whose queue closes the engine's session when it is full, and goes after them.
// The connections take turns, so one that sends much waits for itself.
type forwards struct {
	mu      sync.Mutex
	waiting []*forwarded // the next first
	bytes   map[turn.Pool]int
	wake    chan struct{}
	// Whether c is still in the round it was in when it sent.
	current func(c *conn, round time.Time) bool
}

type forwarded struct {
	c     *conn
	round time.Time
	pool  turn.Pool
	msgs  [][]byte
}

func (r *forwards) add(c *conn, round time.Time, pool turn.Pool, msg []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.bytes[pool]+len(msg) > ForwardedBytes {
		return
	}
	i := slices.IndexFunc(r.waiting, func(x *forwarded) bool { return x.c == c && x.round.Equal(round) })
	if i < 0 {
		i = len(r.waiting)
		r.waiting = append(r.waiting, &forwarded{c: c, round: round, pool: pool})
	}
	r.waiting[i].msgs = append(r.waiting[i].msgs, msg)
	if r.bytes == nil {
		r.bytes = map[turn.Pool]int{}
	}
	r.bytes[pool] += len(msg)
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

func (r *forwards) next() []byte {
	r.mu.Lock()
	defer r.mu.Unlock()
	for len(r.waiting) > 0 {
		x := r.waiting[0]
		r.waiting = r.waiting[1:]
		if !r.current(x.c, x.round) {
			for _, m := range x.msgs {
				r.bytes[x.pool] -= len(m)
			}
			continue
		}
		msg := x.msgs[0]
		r.bytes[x.pool] -= len(msg)
		if x.msgs = x.msgs[1:]; len(x.msgs) > 0 {
			r.waiting = append(r.waiting, x)
		}
		return msg
	}
	return nil
}

func (h *Hub) inRound(c *conn, round time.Time) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.conns[c.cid] == c && c.restartAt.Equal(round)
}

// forward passes on what c's browser sent, and never closes the engine's session over it.
func (h *Hub) forward(a *engineSession, c *conn, msg any) {
	b, err := a.p.encode(msg)
	if err != nil {
		return
	}
	h.mu.Lock()
	round := c.restartAt
	h.mu.Unlock()
	pool := turn.Own
	if c.shareID != "" {
		pool = turn.Shared
	}
	a.p.forwards.add(c, round, pool, b)
}
