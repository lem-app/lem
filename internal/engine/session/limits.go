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

// budgets is a stream's three: its session's, its resource's and, for an
// app, the engine's (nil ones are unlimited). Session and resource limits
// refuse streams and frames; the engine's refuses new streams over its soft
// limits, and frames only over its hard ceiling and past the stream floor.
type budgets struct{ session, resource, engine *Budget }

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
	return true
}

func (p budgets) giveStream() {
	p.session.giveStream()
	p.resource.giveStream()
	p.engine.giveStream()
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
	return true
}

func (p budgets) giveBytes(n int) {
	p.session.giveBytes(n)
	p.resource.giveBytes(n)
	p.engine.giveBytes(n)
}
