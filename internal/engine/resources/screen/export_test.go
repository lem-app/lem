// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import "sync/atomic"

// What the tests of this package's users need of its insides: the pool's
// planted faults, from outside the package.

// FailAt makes the pool's next times at the named place fail: in the
// library, which begins the terminal again, or in the package itself, which
// ends it. hits says how often it has.
func (p *Pool) FailAt(where string, times int, library bool) (hits func() int) {
	var hit atomic.Int64
	p.planted = func(at string, t *term) {
		if at != where || hit.Add(1) > int64(times) {
			return
		}
		if library {
			trapIn(t)
			return
		}
		panic("planted in the package")
	}
	return func() int { return int(min(hit.Load(), int64(times))) }
}

// ForgeAnswers has the library of every terminal the pool makes hand the
// host these answers as the terminal starts, unasked. forged says how many
// it has.
func (p *Pool) ForgeAnswers(answers ...string) (forged func() int) {
	var n atomic.Int64
	p.planted = func(at string, t *term) {
		if at != "start" {
			return
		}
		for _, b := range answers {
			q := t.m.alloc(uint32(len(b)))
			copy(t.m.view(q, uint32(len(b))), b)
			hostReply(t.m.ctx, nil, []uint64{0, 0, uint64(q), uint64(len(b))})
			n.Add(1)
		}
	}
	return func() int { return int(n.Load()) }
}

// HoldTurns takes every turn at composing a snapshot the pool has, until
// release: what two terminals in the middle of long snapshots hold.
func (p *Pool) HoldTurns() (release func()) {
	for range cap(p.composing) {
		p.composing <- struct{}{}
	}
	return func() {
		for range cap(p.composing) {
			<-p.composing
		}
	}
}

// HoldAt stops the first call that comes to the named place there, inside
// the screen, until release. entered is closed once it is there.
func (p *Pool) HoldAt(where string) (entered <-chan struct{}, release func()) {
	in, gate := make(chan struct{}), make(chan struct{})
	var first atomic.Bool
	p.planted = func(at string, _ *term) {
		if at == where && first.CompareAndSwap(false, true) {
			close(in)
			<-gate
		}
	}
	return in, func() { close(gate) }
}

// NoStart makes the library fail at the next snapshot and no instance be
// had for the terminal after, until release: a terminal begun again with
// nothing to begin in, as when the machine has no memory left.
func (p *Pool) NoStart() (release func()) {
	var failed, released atomic.Bool
	p.planted = func(at string, t *term) {
		switch {
		case at == "snapshot" && failed.CompareAndSwap(false, true):
			trapIn(t)
		case at == "start" && !released.Load():
			trapIn(t)
		}
	}
	return func() { released.Store(true) }
}
