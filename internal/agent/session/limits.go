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

// Lem: what one peer, and every peer of an agent together, may hold at
// once (ADR-0004 §6.5). Without them one connection could open streams
// without end, each admitted, each dialling its upstream and each queueing
// up to a full receive window (1 MiB): hostile script in an app's own
// origin shares that connection, and could exhaust the host.
const (
	// MaxStreams is the open streams of one session; a SYN beyond it is
	// reset "busy" before admission, so it costs no provider work.
	MaxStreams = 64
	// MaxQueuedBytes is what one session may hold received and not yet
	// taken by its handlers, over all its streams: 16 full windows. A frame
	// beyond it resets its stream "busy".
	MaxQueuedBytes = 16 << 20
	// AgentMaxStreams is the open streams of every session of one agent:
	// eight full sessions. Each stream holds an upstream connection, so
	// this keeps the agent at half of the usual 1024 descriptors
	// (RLIMIT_NOFILE's default soft limit), the rest for its control
	// channel, peers, tmux and state.
	AgentMaxStreams = 512
	// AgentMaxQueuedBytes is what every session of one agent may hold
	// queued together.
	AgentMaxQueuedBytes = 64 << 20
)

// BusyCode and BusyMessage are the fixed reset of a stream refused for a
// limit; they say nothing of which limit, or of other peers.
const (
	BusyCode    = "busy"
	BusyMessage = "busy"
)

// Budget counts streams and queued bytes against limits. One per session
// (MaxStreams, MaxQueuedBytes) and one shared by every session of an agent
// (Session.Agent).
type Budget struct {
	mu                   sync.Mutex
	streams, bytes       int
	maxStreams, maxBytes int
}

// NewBudget returns a budget of maxStreams streams and maxBytes bytes.
func NewBudget(maxStreams, maxBytes int) *Budget {
	return &Budget{maxStreams: maxStreams, maxBytes: maxBytes}
}

// NewAgentBudget is the budget every session of one agent shares.
func NewAgentBudget() *Budget { return NewBudget(AgentMaxStreams, AgentMaxQueuedBytes) }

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

// budgets is a stream's pair: its session's and its agent's (nil when the
// session has no agent budget).
type budgets struct{ session, agent *Budget }

func (p budgets) takeStream() bool {
	if !p.session.takeStream() {
		return false
	}
	if !p.agent.takeStream() {
		p.session.giveStream()
		return false
	}
	return true
}

func (p budgets) giveStream() {
	p.session.giveStream()
	p.agent.giveStream()
}

func (p budgets) takeBytes(n int) bool {
	if !p.session.takeBytes(n) {
		return false
	}
	if !p.agent.takeBytes(n) {
		p.session.giveBytes(n)
		return false
	}
	return true
}

func (p budgets) giveBytes(n int) {
	p.session.giveBytes(n)
	p.agent.giveBytes(n)
}
