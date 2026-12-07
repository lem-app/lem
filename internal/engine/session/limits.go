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

package session

import "sync"

// Lem: what one peer, one resource and an engine's app peers together may
// hold at once (ADR-0004 §6.5). Without them one connection could open
// streams without end, each admitted, each dialling its upstream and each
// queueing up to a full receive window (1 MiB): hostile script in an app's
// own origin shares that connection, and could exhaust the host. The
// resource budget makes that app's tabs exhaust only that app; terminals are
// outside the engine-wide one, so no app can refuse a terminal anything.
const (
	// MaxStreams is the open streams of one session; a SYN beyond it is
	// reset "busy" before admission, so it costs no provider work.
	MaxStreams = 64
	// MaxQueuedBytes is what one session may hold received and not yet
	// taken by its handlers, over all its streams: 16 full windows. A frame
	// beyond it resets its stream "busy".
	MaxQueuedBytes = 16 << 20
	// ResourceMaxStreams and ResourceMaxQueuedBytes bound every session of
	// one resource together (its tabs): two full sessions' streams, one
	// session's bytes. A SYN or a frame beyond them is refused as the
	// session limits are.
	ResourceMaxStreams     = 2 * MaxStreams
	ResourceMaxQueuedBytes = MaxQueuedBytes
	// EngineMaxStreams is the open streams of every app session of one
	// engine: eight full sessions. Each holds an upstream connection, so
	// this keeps the engine at half of the usual 1024 descriptors
	// (RLIMIT_NOFILE's default soft limit), the rest for its control
	// channel, peers, terminals, tmux and state.
	EngineMaxStreams = 512
	// EngineMaxQueuedBytes: while every app session together holds this much
	// queued, a new app stream is refused.
	EngineMaxQueuedBytes = 64 << 20
	// EngineHardQueuedBytes is the ceiling on what every app session holds
	// together: a frame of an admitted app stream that would take the total
	// past it is refused (its stream reset busy), unless the stream holds
	// less than StreamFloorBytes, which every admitted stream may always
	// queue. App input is therefore at most EngineHardQueuedBytes plus
	// EngineMaxStreams floors: 128 MiB + 512 × 64 KiB = 160 MiB.
	EngineHardQueuedBytes = 128 << 20
	// StreamFloorBytes is two full frames: enough for a request's headers
	// and a first piece of its body, so an admitted stream is never starved
	// outright by other apps' input.
	StreamFloorBytes = 64 << 10
)

// Guest limits (ADR-0013 §8): a guest's app streams count in the limits
// above and, besides, in these, so that guests can refuse each other but
// never the owner his reserve. Fixed, like the limits above.
const (
	// GuestAppMaxStreams is the streams every guest of one app may hold
	// together: the owner keeps ResourceMaxStreams less this, 32.
	GuestAppMaxStreams = 96
	// GuestAppMaxQueuedBytes is what every guest of one app may hold
	// received and not yet taken: three quarters of the app's
	// ResourceMaxQueuedBytes, so guests' frames can never fill the app's
	// own bytes and refuse the owner's.
	GuestAppMaxQueuedBytes = ResourceMaxQueuedBytes / 4 * 3
	// GuestPersonMaxStreams is one guest's streams on one app, over all his
	// connections to it.
	GuestPersonMaxStreams = 64
	// GuestEngineMaxStreams is every guest's app streams on one engine: the
	// owner keeps EngineMaxStreams less this, 256.
	GuestEngineMaxStreams = 256
	// GuestEngineMaxQueuedBytes: while guests hold this much received and
	// not yet taken, across apps, no new guest app stream is admitted; and a
	// guest's frame that would take them past it is refused unless its
	// stream holds under StreamFloorBytes. Guests together then hold at most
	// 32 MiB plus GuestEngineMaxStreams floors (48 MiB), under the engine's
	// EngineMaxQueuedBytes, so they can never close the owner's new app
	// streams.
	GuestEngineMaxQueuedBytes = 32 << 20
)

// noByteLimit is the bytes of a budget that limits streams only.
const noByteLimit = 1 << 62

// NewGuestAppBudget is the budget every guest connection to one app
// shares: GuestAppMaxStreams, GuestAppMaxQueuedBytes.
func NewGuestAppBudget() *Budget { return NewBudget(GuestAppMaxStreams, GuestAppMaxQueuedBytes) }

// NewGuestPersonBudget is the budget one guest's connections to one app
// share: GuestPersonMaxStreams.
func NewGuestPersonBudget() *Budget { return NewBudget(GuestPersonMaxStreams, noByteLimit) }

// NewGuestEngineBudget is the budget every guest app connection of one
// engine shares: GuestEngineMaxStreams, GuestEngineMaxQueuedBytes.
func NewGuestEngineBudget() *Budget {
	b := NewBudget(GuestEngineMaxStreams, GuestEngineMaxQueuedBytes)
	b.hardBytes, b.floor = GuestEngineMaxQueuedBytes, StreamFloorBytes
	return b
}

// BusyCode and BusyMessage are the fixed reset of a stream refused for a
// limit; they say nothing of which limit, or of other peers.
const (
	BusyCode    = "busy"
	BusyMessage = "busy"
)

// Budget counts streams and queued bytes against limits: one per session,
// one per resource (Session.Resource), one for an engine's app sessions
// (Session.Engine).
type Budget struct {
	mu                   sync.Mutex
	streams, bytes       int
	maxStreams, maxBytes int
	// hardBytes, if set, is the engine-wide ceiling on queued bytes that a
	// frame may not pass unless its stream holds under floor.
	hardBytes, floor int
}

// NewBudget returns a budget of maxStreams streams and maxBytes bytes.
func NewBudget(maxStreams, maxBytes int) *Budget {
	return &Budget{maxStreams: maxStreams, maxBytes: maxBytes}
}

// NewEngineBudget is the budget an engine's app sessions share.
func NewEngineBudget() *Budget {
	b := NewBudget(EngineMaxStreams, EngineMaxQueuedBytes)
	b.hardBytes, b.floor = EngineHardQueuedBytes, StreamFloorBytes
	return b
}

// NewResourceBudget is the budget the sessions of one resource share.
func NewResourceBudget() *Budget { return NewBudget(ResourceMaxStreams, ResourceMaxQueuedBytes) }

func (b *Budget) takeStream() bool {
	if b == nil {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.streams >= b.maxStreams {
		return false
	}
	b.streams++
	return true
}

func (b *Budget) giveStream() {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.streams--
	b.mu.Unlock()
}

// admits takes a stream slot if there is one and the budget's bytes are
// under their limit (the engine-wide check of a new stream).
func (b *Budget) admits() bool {
	if b == nil {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.streams >= b.maxStreams || b.bytes >= b.maxBytes {
		return false
	}
	b.streams++
	return true
}

// addBytes counts n bytes of a stream that already holds held: always under
// the budget's floor, else only while the total stays within hardBytes (the
// engine-wide count; maxBytes gates new streams, not frames).
func (b *Budget) addBytes(n, held int) bool {
	if b == nil || n == 0 {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.hardBytes > 0 && b.bytes+n > b.hardBytes && held+n > b.floor {
		return false
	}
	b.bytes += n
	return true
}

func (b *Budget) takeBytes(n int) bool {
	if b == nil || n == 0 {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if n > b.maxBytes-b.bytes {
		return false
	}
	b.bytes += n
	return true
}

func (b *Budget) giveBytes(n int) {
	if b == nil || n == 0 {
		return
	}
	b.mu.Lock()
	b.bytes -= n
	b.mu.Unlock()
}

// Held reports the streams and bytes held now.
func (b *Budget) Held() (streams, bytes int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.streams, b.bytes
}

// guestBytes takes n bytes of a guest budget for a stream already holding
// held: past its hard ceiling with a floor (the engine's guest budget) as
// addBytes, else within its bytes as takeBytes.
func (b *Budget) guestBytes(n, held int) bool {
	if b != nil && b.hardBytes > 0 {
		return b.addBytes(n, held)
	}
	return b.takeBytes(n)
}

// budgets is a stream's: its session's, its resource's and, for an app,
// the engine's (nil ones are unlimited); for a guest's app stream also the
// guest budgets (ADR-0013 §8). Session and resource limits refuse streams
// and frames; the engine's refuses new streams over its soft limits, and
// frames only over its hard ceiling and past the stream floor. A guest
// budget refuses new streams over its streams or bytes, and frames over its
// bytes (the engine's guest budget: past its ceiling and the floor).
type budgets struct {
	session, resource, engine *Budget
	guest                     []*Budget
}

func (p budgets) takeStream() bool {
	if !p.session.takeStream() {
		return false
	}
	if !p.resource.takeStream() {
		p.session.giveStream()
		return false
	}
	if !p.engine.admits() {
		p.resource.giveStream()
		p.session.giveStream()
		return false
	}
	for i, g := range p.guest {
		if !g.admits() {
			for _, h := range p.guest[:i] {
				h.giveStream()
			}
			p.engine.giveStream()
			p.resource.giveStream()
			p.session.giveStream()
			return false
		}
	}
	return true
}

func (p budgets) giveStream() {
	p.session.giveStream()
	p.resource.giveStream()
	p.engine.giveStream()
	for _, g := range p.guest {
		g.giveStream()
	}
}

// takeBytes takes n bytes for a stream already holding held.
func (p budgets) takeBytes(n, held int) bool {
	if !p.session.takeBytes(n) {
		return false
	}
	if !p.resource.takeBytes(n) {
		p.session.giveBytes(n)
		return false
	}
	if !p.engine.addBytes(n, held) {
		p.resource.giveBytes(n)
		p.session.giveBytes(n)
		return false
	}
	for i, g := range p.guest {
		if !g.guestBytes(n, held) {
			for _, h := range p.guest[:i] {
				h.giveBytes(n)
			}
			p.engine.giveBytes(n)
			p.resource.giveBytes(n)
			p.session.giveBytes(n)
			return false
		}
	}
	return true
}

func (p budgets) giveBytes(n int) {
	p.session.giveBytes(n)
	p.resource.giveBytes(n)
	p.engine.giveBytes(n)
	for _, g := range p.guest {
		g.giveBytes(n)
	}
}
