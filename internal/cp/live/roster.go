// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"log/slog"

	"github.com/lem-app/lem/internal/cp/roster"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// What a user's browsers may ask the stored roster be sent to their machines, a minute.
const RosterDeliversPerUser = 60

// A browser asked for the account's stored roster to reach one of its machines, as after a
// removal. Nothing here checks the chain: the machine takes only what extends its own, and its
// signed answer is the browsers' to verify. A machine that is not the user's, not online, or on
// a session below the roster's version gets nothing, and the browser no answer.
func (h *Hub) deliverRoster(ctx context.Context, b *browserSession, machineID string) {
	user := b.p0.User.ID
	if b.tab != nil || !h.rosterDelivers.Allow(user, h.now()) {
		return
	}
	a := h.engine(machineID)
	if a == nil || a.proto < wire.VersionRoster {
		return
	}
	m, err := h.db.MachineByID(ctx, machineID)
	if err != nil || m.OwnerUserID != user || m.Status != "active" {
		return
	}
	entries, _, err := roster.Entries(ctx, h.db, user)
	if err != nil {
		slog.Warn("cp: roster for a delivery", "machine", machineID, "err", err)
		return
	}
	if len(entries) > 0 {
		a.p.send(&wire.RosterDeliver{Envelope: env(), RC: entries})
	}
}

// A machine's signed roster head: kept for its owner, and relayed to the owner's dashboards as it
// came. The signature is not checked here; the browsers check it against the key they pinned.
func (h *Hub) rosterAck(ctx context.Context, a *engineSession, m *wire.RosterAck) {
	mc, err := h.db.MachineByID(ctx, a.machineID)
	if err != nil || mc.Status != "active" {
		return
	}
	item := wire.RosterAckItem{MachineID: a.machineID, RS: m.RS, RH: m.RH, KV: m.KV, PN: m.PN, Sig: m.Sig}
	if err := roster.StoreAck(ctx, h.db, mc.OwnerUserID, item); err != nil {
		slog.Warn("cp: roster ack", "machine", a.machineID, "err", err)
	}
	h.mu.Lock()
	var socks []*browserSession
	for b := range h.browsers {
		if b.p0.User.ID == mc.OwnerUserID && b.tab == nil {
			socks = append(socks, b)
		}
	}
	h.mu.Unlock()
	for _, b := range socks {
		b.p.send(&wire.BrowserRosterAck{Envelope: env(), MachineID: item.MachineID, RS: item.RS, RH: item.RH, KV: item.KV, PN: item.PN, Sig: item.Sig})
	}
}
