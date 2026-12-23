// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"sync"
	"sync/atomic"
)

// What the tests of this package's users need of its insides: the pool's
// planted faults, from outside the package.

// plantNow sets the planted fault, also while terminals run.
func (p *Pool) plantNow(f func(where string, t *term)) {
	p.planting.Lock()
	defer p.planting.Unlock()
	p.planted = f
}

// FailAt makes the pool's next times at the named place fail: in the
// library, which begins the terminal again, or in the package itself, which
// ends it. hits says how often it has.
func (p *Pool) FailAt(where string, times int, library bool) (hits func() int) {
	var hit atomic.Int64
	p.plantNow(func(at string, t *term) {
		if at != where || hit.Add(1) > int64(times) {
			return
		}
		if library {
			trapIn(t)
			return
		}
		panic("planted in the package")
	})
	return func() int { return int(min(hit.Load(), int64(times))) }
}

// FailAtAndCount is FailAt, and counts the snapshots made after its first failure: none is
// made of a screen that has ended.
func (p *Pool) FailAtAndCount(where string, times int, library bool) (hits, snapshotsAfter func() int) {
	var hit, after atomic.Int64
	p.plantNow(func(at string, t *term) {
		if at == "snapshot" && hit.Load() > 0 {
			after.Add(1)
		}
		if at != where || hit.Add(1) > int64(times) {
			return
		}
		if library {
			trapIn(t)
			return
		}
		panic("planted in the package")
	})
	return func() int { return int(min(hit.Load(), int64(times))) }, func() int { return int(after.Load()) }
}

// ForgeAnswers has the library of every terminal the pool makes hand the
// host these answers as the terminal starts, unasked. forged says how many
// it has.
func (p *Pool) ForgeAnswers(answers ...string) (forged func() int) {
	var n atomic.Int64
	p.plantNow(func(at string, t *term) {
		if at != "start" {
			return
		}
		for _, b := range answers {
			q := t.m.alloc(uint32(len(b)))
			copy(t.m.view(q, uint32(len(b))), b)
			hostReply(t.m.ctx, nil, []uint64{0, 0, uint64(q), uint64(len(b))})
			n.Add(1)
		}
	})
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
	p.plantNow(func(at string, _ *term) {
		if at == where && first.CompareAndSwap(false, true) {
			close(in)
			<-gate
		}
	})
	return in, func() { close(gate) }
}

// KeepBusy makes a terminal that has all the room to give there is, and is
// busy until free: for the others the pool has room bytes. waits says how
// often one has begun to wait for it.
func (p *Pool) KeepBusy(room uint64) (waits func() int, free func(), err error) {
	s, err := p.New(80, 24)
	if err != nil {
		return nil, nil, err
	}
	s.Write(logLines(40000))
	if !p.take(p.lim.Machine - room - p.Memory()) {
		return nil, nil, ErrFull
	}
	var n atomic.Int64
	p.plantNow(func(at string, _ *term) {
		if at == "busy" {
			n.Add(1)
		}
	})
	s.mu.Lock()
	return func() int { return int(n.Load()) }, sync.OnceFunc(s.mu.Unlock), nil
}
