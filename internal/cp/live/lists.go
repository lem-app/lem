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
	relayed := req.Transport == string(protocol.TransportRelay)
	h.mu.Lock()
	wait := h.listWait(p.User.ID, req.MachineID, relayed, h.now())
	h.mu.Unlock()
	if wait > 0 {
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
	ice, note := h.turn.STUN(), h.whyNoRelay(relayState)
	if relayed {
		if ice, note, ok = h.iceFor(w, r, p.User.ID, turn.Own, req.MachineID, req.Transport, relayState); !ok {
			return
		}
	}
	if f := h.ownerMinted.Load(); f != nil {
		(*f)()
	}
	// Asked again as it is counted, for the others minted since: what is refused here or before
	// counts in no limit.
	now := h.now()
	c := &conn{cid: issued.CID, jti: issued.PermitID, machineID: req.MachineID,
		permit: issued.Permit, transport: req.Transport, ice: ice, created: time.Now(), resource: req.MachineID,
		holder: &person{identity: identity{userID: p.User.ID, sid: p.Session.SID}}}
	h.mu.Lock()
	if wait = h.listWait(p.User.ID, req.MachineID, relayed, now); wait == 0 {
		h.listsUser.Add(p.User.ID, now)
		h.listsMachine.Add(p.User.ID+"/"+req.MachineID, now)
		h.conns[issued.CID] = c
	}
	h.mu.Unlock()
	if wait > 0 {
		rateLimited(w, wait)
		return
	}
	if !h.sessionLive(ctx, p) {
		h.forget(issued.CID)
		h.revokePermits(req.MachineID, []string{issued.PermitID})
		httpx.Problem(w, "unauthenticated")
		return
	}
	// A removal that scanned before the record was stored is seen here.
	if !c.holder.allowed(ctx, h, c, a) {
		h.forget(issued.CID)
		h.revokePermits(req.MachineID, []string{issued.PermitID})
		httpx.NotFound(w)
		return
	}
	httpx.Reply(w, r, http.StatusCreated, "connection.create.response", wire.ConnectionCreateResponse{
		CID: issued.CID, Permit: issued.Permit, ICEServers: ice, Relay: note,
		HostKey: wire.HostKey{Pub: protocol.EncodeBase64URL(t.Machine.PublicKey), KeyVersion: t.Machine.KeyVersion},
	})
}

func (c *conn) lists() bool { return c.resource == c.machineID }

// How long until the user could be given another list of the machine, 0 when they could now. h.mu
// is held.
func (h *Hub) listWait(userID, machineID string, relayed bool, now time.Time) time.Duration {
	if relayed && h.relayedLists(userID) >= RelayedLists {
		return time.Minute // when one of them ends is not known
	}
	return max(h.listsUser.FreeIn(userID, now), h.listsMachine.FreeIn(userID+"/"+machineID, now))
}

// h.mu is held.
func (h *Hub) relayedLists(userID string) (n int) {
	for _, c := range h.conns {
		if c.holder.account() == userID && c.lists() && c.transport == string(protocol.TransportRelay) {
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
