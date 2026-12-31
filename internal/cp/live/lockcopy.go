// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"log/slog"
	"sync"

	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// lockPlace is where a machine last said it stands with Lock. Its own session's reader writes it, and
// other machines' sessions read it to pass a Change on.
type lockPlace struct {
	mu    sync.Mutex
	state string
	id    [32]byte
	head  [32]byte
	seq   int
	// Where the copy ended when the machine was last asked, since it said where it stands; -1 before.
	asked int
	// How far this session was sent each lock, so that a machine that says the same again is not.
	sent map[[32]byte]int

	// The roster it goes by; nil from an engine that knows of none, which is sent none.
	roster      *wire.RosterPlace
	rosterAsked bool // since it said where it stands
	rosterGiven rosterGiven
	networks    uint64 // how many lists of the account's machines it was sent
}

// Where Lock is not relayed the control plane keeps nothing of it either.
func (h *Hub) keepsLock(a *engineSession) bool {
	return a.proto >= wire.VersionLockCopy && h.cfg.LockRelay()
}

// awaitsPlace is whether something is sent for what the machine says of its lock, before it is online.
func (h *Hub) awaitsPlace(a *engineSession) bool { return h.keepsLock(a) || a.machines() }

func (h *Hub) lockPlaced(ctx context.Context, a *engineSession, m *wire.LockPlace) {
	if !h.awaitsPlace(a) {
		return
	}
	a.place.mu.Lock()
	a.place.state, a.place.seq, a.place.asked = m.State, m.Seq, -1
	a.place.id, a.place.head = hash32(m.LockID), hash32(m.Head)
	a.place.roster, a.place.rosterAsked = m.Roster, false
	a.place.mu.Unlock()
	// Before anything is read: what is kept or changed from here on is passed on to this session too.
	h.mu.Lock()
	h.placed[a] = true
	h.mu.Unlock()
	if h.keepsLock(a) {
		h.compareLock(ctx, a)
	}
	h.giveNetwork(ctx, a)
}

// compareLock gives the machine what it lacks of its lock, or asks it for what the copy lacks. A head
// beside the copy's own is a split: the machine keeps its history, the copy keeps its own, and neither
// is told.
func (h *Hub) compareLock(ctx context.Context, a *engineSession) {
	p := &a.place
	p.mu.Lock()
	defer p.mu.Unlock()
	var at store.LockPoint
	var err error
	switch p.state {
	case wire.LockOn:
		at, err = h.db.StandOnLock(ctx, a.machineID, p.id, p.seq, p.head)
	case wire.LockOff:
		if err = h.db.LeaveLock(ctx, a.machineID); err == nil {
			at, err = h.db.LockPoint(ctx, a.machineID, p.id, p.seq, p.head)
		}
	case wire.LockNone:
		err = h.db.LeaveLock(ctx, a.machineID)
	}
	if err != nil {
		slog.Error("cp: a machine's place in a lock", "machine", a.machineID, "err", err)
		return
	}
	// Nobody waits for the rest of a lock that is off here and that no other machine is on.
	wanted := p.state == wire.LockOn || p.state == wire.LockOff && at.Seq > 0
	if wanted && !at.Has && p.seq > at.Seq && at.Seq > p.asked {
		p.asked = at.Seq
		ask := &wire.LockAsk{Envelope: env(), LockID: protocol.EncodeBase64URL(p.id[:]), Seq: at.Seq}
		if at.Seq > 0 {
			ask.Head = protocol.EncodeBase64URL(at.Head[:])
		}
		a.p.send(ask)
		return
	}
	h.giveLock(ctx, a, at)
	h.compareRoster(ctx, a, at)
}

// giveLock sends what follows the machine's place in the copy. a.place.mu is held.
func (h *Hub) giveLock(ctx context.Context, a *engineSession, at store.LockPoint) {
	p := &a.place
	after := 0
	switch {
	case p.state == wire.LockOn && at.Has:
		after = p.seq
	case p.state != wire.LockJoining:
		return
	}
	statements, err := h.db.LockAfter(ctx, a.machineID, p.id, max(after, p.sent[p.id]))
	if err != nil {
		slog.Error("cp: a lock's copy", "machine", a.machineID, "err", err)
		return
	}
	if len(statements) == 0 {
		return
	}
	if p.sent == nil {
		p.sent = map[[32]byte]int{}
	}
	p.sent[p.id] = statements[len(statements)-1].Seq
	for len(statements) > 0 {
		var m *wire.LockChanges
		m, statements = lockPart(p.id, statements)
		a.p.send(m)
	}
}

// lockPart is the next message of a run of statements, and those after it.
func lockPart(id [32]byte, run []store.LockStatement) (*wire.LockChanges, []store.LockStatement) {
	m := &wire.LockChanges{Envelope: env(), LockID: protocol.EncodeBase64URL(id[:]), Changes: []string{}}
	for i, s := range run {
		signed, head := protocol.EncodeBase64URL(s.Signed), protocol.EncodeBase64URL(s.Head[:])
		if s.Genesis != nil {
			m.First, m.Genesis, m.Head = signed, protocol.EncodeBase64URL(s.Genesis), head
		} else if !m.Add(signed, head) {
			return m, run[i:]
		}
	}
	return m, nil
}

// lockHanded is a part of the machine's lock for the copy. The machine is not told what became of it.
func (h *Hub) lockHanded(ctx context.Context, a *engineSession, m *wire.LockChanges) {
	id := hash32(m.LockID)
	a.place.mu.Lock()
	state, mine := a.place.state, a.place.id == id
	a.place.mu.Unlock()
	if !h.keepsLock(a) || !mine || state != wire.LockOn && state != wire.LockOff || !h.allowLockPart(a) {
		return
	}
	part := store.LockPart{LockID: id, Head: hash32(m.Head)}
	if m.First != "" {
		part.First, part.Genesis = decoded(m.First), decoded(m.Genesis)
	}
	for _, c := range m.Changes {
		part.Changes = append(part.Changes, decoded(c))
	}
	if err := h.db.AddLockPart(ctx, a.machineID, h.cfg.PasskeyHost(), part); err != nil {
		slog.Warn("cp: a lock's copy: not kept", "machine", a.machineID, "err", err)
	} else {
		h.passLockOn(ctx, a)
	}
	h.compareLock(ctx, a)
}

func (h *Hub) passLockOn(ctx context.Context, from *engineSession) {
	for _, a := range h.placedBeside(from) {
		a.place.mu.Lock()
		at, err := h.db.LockPoint(ctx, a.machineID, a.place.id, a.place.seq, a.place.head)
		if err != nil {
			slog.Error("cp: a lock's copy", "machine", a.machineID, "err", err)
		} else {
			h.giveLock(ctx, a, at)
			h.compareRoster(ctx, a, at)
		}
		a.place.mu.Unlock()
	}
}

// placedBeside is the owner's other machines alone: a part costs no other account's sessions anything.
func (h *Hub) placedBeside(from *engineSession) []*engineSession {
	h.mu.Lock()
	defer h.mu.Unlock()
	var others []*engineSession
	for a := range h.placed {
		if a != from && a.ownerID == from.ownerID {
			others = append(others, a)
		}
	}
	return others
}

// Of a member the contract has checked, or of one that is not there.
func decoded(s string) []byte {
	b, _ := protocol.DecodeBase64URL(s)
	return b
}

func hash32(s string) (h [32]byte) {
	copy(h[:], decoded(s))
	return h
}
