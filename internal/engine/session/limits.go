// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package session

import "sync"

// Without these one connection could open streams without end, each queueing a full window, and
// hostile script in an app's origin shares it. Terminals are outside the engine-wide budget, so
// no app can refuse a terminal anything.
const (
	// Reset busy before admission, so it costs no provider work.
	MaxStreams             = 64
	MaxQueuedBytes         = 16 << 20
	ResourceMaxStreams     = 2 * MaxStreams
	ResourceMaxQueuedBytes = MaxQueuedBytes
	// Half of the usual 1024 RLIMIT_NOFILE soft limit: each stream holds an upstream connection.
	EngineMaxStreams     = 512
	EngineMaxQueuedBytes = 64 << 20
	// App input is then at most 128 MiB + 512 × 64 KiB floors = 160 MiB.
	EngineHardQueuedBytes = 128 << 20
	// So an admitted stream is never starved outright by other apps' input.
	StreamFloorBytes = 64 << 10
)

// Guests can refuse each other but never the owner the reserve, of an app or of a terminal.
const (
	GuestAppMaxStreams = 96
	// Three quarters, so guests' frames can never fill the resource's own bytes and refuse the owner's.
	GuestAppMaxQueuedBytes = ResourceMaxQueuedBytes / 4 * 3
	GuestPersonMaxStreams  = 64
	GuestEngineMaxStreams  = 256
	// Guests then hold at most 32 MiB plus 48 MiB of floors, under EngineMaxQueuedBytes, so they
	// can never close the owner's new app streams.
	GuestEngineMaxQueuedBytes = 32 << 20
)

// What the owner's other machines hold here together, so they never take from the owner's budgets or
// a guest's.
const (
	MachineMaxStreams     = 128
	MachineMaxQueuedBytes = 32 << 20
)

// What any one of them holds, half of what there is, so that it never keeps the others out.
const (
	OneMachineMaxStreams            = 64
	OneMachineMaxQueuedBytes        = 16 << 20
	OneMachineServiceMaxQueuedBytes = 8 << 20
)

const noByteLimit = 1 << 62

func NewGuestAppBudget() *Budget { return NewBudget(GuestAppMaxStreams, GuestAppMaxQueuedBytes) }

func NewGuestPersonBudget() *Budget { return NewBudget(GuestPersonMaxStreams, noByteLimit) }

func NewGuestEngineBudget() *Budget {
	b := NewBudget(GuestEngineMaxStreams, GuestEngineMaxQueuedBytes)
	b.hardBytes, b.floor = GuestEngineMaxQueuedBytes, StreamFloorBytes
	return b
}

func NewMachineBudget() *Budget {
	b := NewBudget(MachineMaxStreams, MachineMaxQueuedBytes)
	b.hardBytes, b.floor = MachineMaxQueuedBytes, StreamFloorBytes
	return b
}

func NewOneMachineBudget() *Budget {
	return NewBudget(OneMachineMaxStreams, OneMachineMaxQueuedBytes)
}

func NewOneMachineServiceBudget() *Budget {
	return NewBudget(OneMachineMaxStreams, OneMachineServiceMaxQueuedBytes)
}

// They say nothing of which limit, or of other peers.
const (
	BusyCode    = "busy"
	BusyMessage = "busy"
)

type Budget struct {
	mu                   sync.Mutex
	streams, bytes       int
	maxStreams, maxBytes int
	hardBytes, floor     int
}

func NewBudget(maxStreams, maxBytes int) *Budget {
	return &Budget{maxStreams: maxStreams, maxBytes: maxBytes}
}

func NewEngineBudget() *Budget {
	b := NewBudget(EngineMaxStreams, EngineMaxQueuedBytes)
	b.hardBytes, b.floor = EngineHardQueuedBytes, StreamFloorBytes
	return b
}

// LimitStreams holds the connection to n open streams, fewer than MaxStreams. Set before its first frame.
func (s *Session) LimitStreams(n int) { s.budget = NewBudget(n, MaxQueuedBytes) }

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

// maxBytes gates new streams, not frames; frames pass hardBytes only under the floor.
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

func (b *Budget) Held() (streams, bytes int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.streams, b.bytes
}

func (b *Budget) guestBytes(n, held int) bool {
	if b != nil && b.hardBytes > 0 {
		return b.addBytes(n, held)
	}
	return b.takeBytes(n)
}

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
