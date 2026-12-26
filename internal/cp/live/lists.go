// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"errors"
	"net/http"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A connection that lists the machine's agent sessions and opens nothing else. The machine's ID is
// the resource it is for, and no other connection's.
func (h *Hub) connectList(w http.ResponseWriter, r *http.Request, p auth.Principal, req *wire.ConnectionCreateRequest) {
	if req.UserID != p.User.ID {
		httpx.Problem(w, "user_mismatch")
		return
	}
	h.replace(p, req, req.MachineID, nil)
	ctx := r.Context()
	t, err := h.az.Authorize(ctx, p, authz.MachineConnect, authz.Machine(req.MachineID))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	a := h.engine(req.MachineID)
	if a == nil {
		httpx.Problem(w, "unavailable")
		return
	}
	if a.proto < wire.VersionSessionsList {
		httpx.Problem(w, "engine_outdated")
		return
	}
	if wait := h.spendList(p.User.ID, req.MachineID, h.now()); wait > 0 {
		rateLimited(w, wait)
		return
	}
	relayState, ok := h.relayFor(w, r, p.User.ID, turn.Own, req.Transport)
	if !ok {
		return
	}
	fp, err := protocol.DecodeBase64URL(req.FPB)
	if err != nil || len(fp) != 32 {
		httpx.Problem(w, "bad_request")
		return
	}
	issued, err := h.signer.IssueConnection(ctx, p, t, signing.ConnectionRequest{
		Resource: req.MachineID, Action: protocol.ActSessionsList, BrowserFP: protocol.Fingerprint(fp),
		Transport: protocol.Transport(req.Transport),
	}, h.now())
	if errors.Is(err, signing.ErrNotAllowed) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	relayed := req.Transport == string(protocol.TransportRelay)
	ice, note := h.turn.STUN(), h.whyNoRelay(relayState)
	if relayed {
		if ice, note, ok = h.iceFor(w, r, p.User.ID, turn.Own, req.MachineID, req.Transport, relayState); !ok {
			return
		}
	}
	if f := h.ownerMinted.Load(); f != nil {
		(*f)()
	}
	h.mu.Lock()
	full := relayed && h.relayedLists(p.User.ID) >= RelayedLists
	if !full {
		h.conns[issued.CID] = &conn{cid: issued.CID, jti: issued.PermitID, machineID: req.MachineID, userID: p.User.ID,
			sid: p.Session.SID, permit: issued.Permit, transport: req.Transport, ice: ice, created: time.Now(),
			resource: req.MachineID}
	}
	h.mu.Unlock()
	if full {
		// When one of them ends is not known.
		rateLimited(w, time.Minute)
		return
	}
	if !h.sessionLive(ctx, p) {
		h.forget(issued.CID)
		h.revokePermits(req.MachineID, []string{issued.PermitID})
		httpx.Problem(w, "unauthenticated")
		return
	}
	httpx.Reply(w, r, http.StatusCreated, "connection.create.response", wire.ConnectionCreateResponse{
		CID: issued.CID, Permit: issued.Permit, ICEServers: ice, Relay: note,
		HostKey: wire.HostKey{Pub: protocol.EncodeBase64URL(t.Machine.PublicKey), KeyVersion: t.Machine.KeyVersion},
	})
}

func (c *conn) lists() bool { return c.resource == c.machineID }

// spendList counts one list in both of its windows, or in neither and says how long until it could.
func (h *Hub) spendList(userID, machineID string, now time.Time) time.Duration {
	h.listSpend.Lock()
	defer h.listSpend.Unlock()
	machine := userID + "/" + machineID
	if wait := max(h.listsUser.FreeIn(userID, now), h.listsMachine.FreeIn(machine, now)); wait > 0 {
		return wait
	}
	h.listsUser.Add(userID, now)
	h.listsMachine.Add(machine, now)
	return 0
}

// h.mu is held.
func (h *Hub) relayedLists(userID string) (n int) {
	for _, c := range h.conns {
		if c.userID == userID && c.lists() && c.transport == string(protocol.TransportRelay) {
			n++
		}
	}
	return n
}

// Why asking for the relay would be refused, "" when it would not: a list that found no direct path
// asks only then.
func (h *Hub) whyNoRelay(s relay.State) string {
	switch {
	case s == relay.Exhausted:
		return "exhausted"
	case s == relay.Unavailable, !h.turn.RelayAvailable():
		return "unavailable"
	}
	return ""
}
