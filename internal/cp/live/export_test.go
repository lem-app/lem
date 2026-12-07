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

package live

import (
	"context"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// LiveSockets is how many sockets a handler is still serving.
func (h *Hub) LiveSockets() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.live)
}

// FailOpSends makes every later operation.request fail to queue, as when
// the engine's socket is closing.
func (h *Hub) FailOpSends() {
	f := func(a *engineSession) { a.p.close(wire.CloseReauth, "test: closing") }
	h.beforeOpSend.Store(&f)
}

// OpRoutes is how many operation routes the hub holds.
func (h *Hub) OpRoutes() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.ops)
}

// Conns is how many connections the hub holds (created, opened or not).
func (h *Hub) Conns() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.conns)
}

// BeforeAttach runs f in each engine handshake between its hello_ack and
// its attach, where a slow database write or a descheduled handler would
// hold it.
func (h *Hub) BeforeAttach(f func()) { h.beforeAttach.Store(&f) }

// SlowUpgrades holds each signaling socket for d between its upgrade and
// its handler serving it, as a busy control plane might.
func (h *Hub) SlowUpgrades(d time.Duration) {
	f := func() { time.Sleep(d) }
	h.afterUpgrade.Store(&f)
}

// BeforeConfirm runs f in each confirm after the share was read and
// checked and before the confirm is marked in flight, where another
// confirm could run to its end.
func (h *Hub) BeforeConfirm(f func(shareID string)) { h.beforeConfirm.Store(&f) }

// BeforeEnd runs f in each owner's end of a share (POST .../revoke) after
// the share was read and before the store ends it, where a confirm could
// activate it.
func (h *Hub) BeforeEnd(f func(shareID string)) { h.beforeEnd.Store(&f) }

// BeforeActivate runs f in each confirm after the engine granted and
// before the share is activated, where another confirm's activation could
// land; the activation runs with the context f returns.
func (h *Hub) BeforeActivate(f func(ctx context.Context, shareID string) context.Context) {
	h.beforeActivate.Store(&f)
}

// SessionAsSeen calls f with what each email acceptance's lookup of the
// inviting session (auth.SessionPrincipal) answered, so that a test can
// tell that check's refusal from the signer's or authz's later one. Set it
// before the acceptance.
func (h *Hub) SessionAsSeen(f func(error)) {
	next := h.sessionAs
	h.sessionAs = func(ctx context.Context, sid, user string) (auth.Principal, error) {
		p, err := next(ctx, sid, user)
		f(err)
		return p, err
	}
}

// GuestMinted runs f in each guest connection's creation after its permit
// is minted and before the connection is recorded, where a revocation of
// the share could land.
func (h *Hub) GuestMinted(f func()) { h.guestMinted.Store(&f) }

// EncodeGrantAt is the share.grant the control plane builds for a share of
// kind on resource in role (repin or not), encoded for a session at proto
// as sendGrant encodes it.
func EncodeGrantAt(proto int, kind, resource string, role protocol.Role, repin bool) ([]byte, error) {
	s := store.Share{ID: "shr_01JDX5Q0Z8K3M4N5P6R7S8T9Z1", ResourceKind: kind, ResourceID: resource, Role: role}
	return encodeGrant(proto, grantDocument(s, store.User{ID: "u_bob"}, time.Unix(1_900_000_000, 0), repin))
}
