// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"log/slog"
	"time"

	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// rosterGiven is which roster a machine was sent and where in its lock it stood. One that refused it before a
// Change may take it after.
type rosterGiven struct {
	head     [32]byte
	stateSeq int
	at       int
}

// sendListed sends a list of the owner's machines, or the question for one, to a machine that is still one of
// them. The list was read before this: it names nobody who was added after, and the machine may have been
// removed since.
func (h *Hub) sendListed(ctx context.Context, a *engineSession, msg any) bool {
	if f := h.beforeListed.Load(); f != nil {
		(*f)()
	}
	m, err := h.db.MachineByID(ctx, a.machineID)
	if err != nil {
		slog.Error("cp: a machine that is to have a list", "machine", a.machineID, "err", err)
		return false
	}
	return m.Status == "active" && a.p.send(msg)
}

// compareRoster gives the machine the copy's roster where that is newer, or asks for the machine's. It goes
// after giveLock, for a roster of a new epoch means nothing before the Change that began it. a.place.mu is held.
func (h *Hub) compareRoster(ctx context.Context, a *engineSession, at store.LockPoint) {
	p := &a.place
	if p.roster == nil || p.state != wire.LockOn || !at.Has {
		return
	}
	r, err := h.db.LockRoster(ctx, a.machineID, p.id)
	if err != nil {
		slog.Error("cp: a lock's list of machines", "machine", a.machineID, "err", err)
		return
	}
	var kept wire.RosterPlace
	if r.Seq > 0 && !r.Lapsed {
		kept = wire.RosterPlace{Seq: r.Seq, Head: protocol.EncodeBase64URL(r.Head[:])}
	}
	given := rosterGiven{head: r.Head, stateSeq: r.StateSeq, at: p.seq}
	switch {
	// Before that state the machine may be in an earlier epoch, whose numbers say nothing here.
	case kept.Seq > 0 && (kept.Seq > p.roster.Seq || p.seq < r.StateSeq):
		if p.rosterGiven != given && h.sendListed(ctx, a, &wire.LockRoster{Envelope: env(), Roster: protocol.EncodeBase64URL(r.Signed)}) {
			p.rosterGiven = given
		}
	case p.seq == at.Seq && p.roster.Seq > kept.Seq && p.roster.Seq >= r.Seq && !p.rosterAsked:
		p.rosterAsked = true
		h.sendListed(ctx, a, &wire.LockAsk{Envelope: env(), LockID: protocol.EncodeBase64URL(p.id[:]), Seq: at.Seq,
			Head: protocol.EncodeBase64URL(at.Head[:]), Roster: &kept})
	}
}

// rosterHanded is a machine's roster for the copy. The machine is not told what became of it.
func (h *Hub) rosterHanded(ctx context.Context, a *engineSession, m *wire.LockRoster) {
	a.place.mu.Lock()
	on, id := a.place.roster != nil && a.place.state == wire.LockOn, a.place.id
	a.place.mu.Unlock()
	if !h.keepsLock(a) || !on || !h.allowLockPart(a) {
		return
	}
	if err := h.db.AddRoster(ctx, a.machineID, h.cfg.PasskeyHost(), id, decoded(m.Roster)); err != nil {
		slog.Warn("cp: a lock's list of machines: not kept", "machine", a.machineID, "err", err)
	} else {
		h.passLockOn(ctx, a)
	}
	h.compareLock(ctx, a)
}

// giveNetwork sends the account's machines to one that says its Lock is off.
func (h *Hub) giveNetwork(ctx context.Context, a *engineSession) {
	p := &a.place
	// Held over the read, so that no older list follows a newer one.
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.roster == nil || p.state != wire.LockOff && p.state != wire.LockNone {
		return
	}
	ms, err := h.db.MachinesByTenant(ctx, a.tenantID)
	if err != nil {
		slog.Error("cp: an account's list of machines", "machine", a.machineID, "err", err)
		return
	}
	list := []wire.PinnedMachine{}
	for _, m := range ms {
		if m.Status != "active" {
			continue
		}
		key, err := protocol.ParseMachineKey(protocol.KeyAlgEd25519, m.PublicKey)
		if err != nil {
			slog.Error("cp: a machine's key", "machine", m.ID, "err", err)
			continue
		}
		if len(list) == lock.MaxRosterMachines {
			slog.Warn("cp: an account has more machines than a list holds", "machine", a.machineID)
			break
		}
		id := key.ID()
		list = append(list, wire.PinnedMachine{Machine: m.ID, KeyVersion: m.KeyVersion, Alg: protocol.KeyAlgEd25519, KeyID: protocol.EncodeBase64URL(id[:])})
	}
	p.networks++
	h.sendListed(ctx, a, &wire.NetworkRoster{Envelope: env(), Seq: p.networks, Machines: list})
}

// MachineAdded is for after an enrollment.
func (h *Hub) MachineAdded(ctx context.Context, m store.Machine) { h.networkChanged(ctx, m.TenantID) }

// The machines are changed whether or not whoever asked for that waits for the answer.
func (h *Hub) networkChanged(ctx context.Context, tenantID string) {
	ctx = context.WithoutCancel(ctx)
	h.mu.Lock()
	var as []*engineSession
	for a := range h.placed {
		if a.tenantID == tenantID {
			as = append(as, a)
		}
	}
	h.mu.Unlock()
	for _, a := range as {
		h.giveNetwork(ctx, a)
	}
}

// lacks is whether a machine with Lock on goes by a roster that does not name another, which it then refuses.
// The machine decides: what its roster says is known here only where the copy has the same one. With Lock off
// its list is the account's machines.
func (h *Hub) lacks(ctx context.Context, a *engineSession, machineID string, keyVersion uint32) bool {
	a.place.mu.Lock()
	on, id, by := a.place.state == wire.LockOn, a.place.id, a.place.roster
	a.place.mu.Unlock()
	if !on || by == nil {
		return false
	}
	if by.Seq == 0 {
		return true
	}
	r, err := h.db.LockRoster(ctx, a.machineID, id)
	if err != nil {
		slog.Error("cp: a lock's list of machines", "machine", a.machineID, "err", err)
		return false
	}
	if protocol.EncodeBase64URL(r.Head[:]) != by.Head {
		return false
	}
	list, err := r.List()
	if err != nil {
		slog.Error("cp: a lock's list of machines", "machine", a.machineID, "err", err)
		return false
	}
	m, named := lock.MachineIn(list.Machines, machineID)
	return !named || m.KeyVersion != keyVersion
}

// allowLockPart is for what is checked by signatures before it is kept.
func (h *Hub) allowLockPart(a *engineSession) bool {
	now := time.Now()
	if !h.lockPartsMachine.Allow(a.machineID, now) || !h.lockPartsUser.Allow(a.ownerID, now) {
		slog.Warn("cp: a lock's copy: too many parts", "machine", a.machineID)
		return false
	}
	return true
}
