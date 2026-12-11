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
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// createConnection is POST /v1/connections (ADR-0002 §9): authorise, check
// the resource is on that machine, mint the one-resource permit bound to
// the frame's certificate and the transport, mint TURN credentials for
// this connection only, and keep the cid for the session's socket to open.
//
// The order: the body (400, a missing user_id included); the user (403
// user_mismatch), before anything else is looked up, charged or minted: a
// page built for another user than the session's (left open while the
// browser signed in as someone else) gets no permit, no TURN credential and
// no word of the machine, and frames nothing at an origin labelled for its
// own user; then authorisation, the resource, the limits and the relay.
func (h *Hub) createConnection(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "connection.create.request")
	if !ok {
		return
	}
	h.connect(w, r, p, v.(*wire.ConnectionCreateRequest), nil)
}

// connect is createConnection's work after the body, for the dashboard's
// connections (tab nil) and a tab's (ADR-0014 §5.2: POST
// /__lem/tab/connections, by the same code and checks), which is recorded
// with its tab session and key and checked against them once recorded.
func (h *Hub) connect(w http.ResponseWriter, r *http.Request, p auth.Principal, req *wire.ConnectionCreateRequest, tab *tabRef) {
	if req.UserID != p.User.ID {
		httpx.Problem(w, "user_mismatch")
		return
	}
	// The attempt this one replaces stops counting before anything is
	// counted: a fallback to the relay (connection.ts, 11) or a reconnect
	// would otherwise find the one it gave up still held, and a guest's
	// two connections already used up (the field report of 2026-12-08).
	h.replace(p, req, tab)
	if req.ShareID != "" {
		// A guest's connection (ADR-0010 §6.4): only under the share it
		// names, never the owner's decision.
		h.createGuestConnection(w, r, p, req, tab)
		return
	}
	ctx, now := r.Context(), time.Now()
	t, err := h.az.Authorize(ctx, p, authz.MachineConnect, authz.Machine(req.MachineID))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	kind, err := h.resourceKind(ctx, req.MachineID, req.Resource)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	action := map[string]protocol.Action{"terminal": protocol.ActTerminalAttach, "app": protocol.ActAppOpen}[kind]
	if action == "" {
		httpx.NotFound(w) // not on that machine: the same answer as an unknown machine
		return
	}
	if h.engine(req.MachineID) == nil {
		httpx.Problem(w, "unavailable")
		return
	}
	// Limits: per user, per machine, and the ceiling per resource (the
	// dashboard enforces N-30's reconnect cap; see ConnectsPerResource).
	if !h.connectsUser.Allow(p.User.ID, now) || !h.connectsMachine.Allow(req.MachineID, now) ||
		!h.connectsResource.Allow(p.User.ID+"/"+req.Resource, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	// The owner's own machine: the own pool (ADR-0015 §8.4). A request with
	// share_id never reaches here (createGuestConnection).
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
		Resource: req.Resource, Action: action, BrowserFP: protocol.Fingerprint(fp),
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
	ice, note, ok := h.iceFor(w, r, p.User.ID, turn.Own, req.MachineID, req.Transport, relayState)
	if !ok {
		return
	}
	if f := h.ownerMinted.Load(); f != nil {
		(*f)()
	}
	h.mu.Lock()
	h.conns[issued.CID] = &conn{cid: issued.CID, jti: issued.PermitID, machineID: req.MachineID, userID: p.User.ID,
		sid: p.Session.SID, permit: issued.Permit, transport: req.Transport, ice: ice, created: now,
		resource: req.Resource, tabID: tab.tabID(), jkt: tab.key()}
	h.mu.Unlock()
	if !h.sessionLive(ctx, p) {
		h.forget(issued.CID)
		h.revokePermits(req.MachineID, []string{issued.PermitID})
		httpx.Problem(w, "unauthenticated")
		return
	}
	// As sessionLive, for a tab's: an end or a re-key that scanned before
	// the record was stored is seen here.
	if !h.tabStillAllowed(ctx, tab.tabID(), tab.key()) {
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

// replace ends the attempt req.Replaces names, when it is the caller's own
// that never connected (connection.ts, 14), or the caller's own connection
// that a restart may have failed to bring back (ADR-0017 §2, the
// fallback): one whose socket is gone (an orphan), or one with a restart
// accepted and neither completed nor refused, within RestartInFlight +
// RestartEvery of its acceptance. The same user, session, tab session
// and key (none, for the dashboard's), machine, resource and share. A
// connection held by a live page and not in a restart is never ended
// here. It is forgotten, so nothing counts it any
// more, and its permit is revoked on its engine, which ends the handshake
// at once (policy.revoke ends a pending lease: the engine's watch). A
// machine with no routable session gets the revocation with its next
// session; until then its engine holds the attempt at most its handshake
// deadline (30 s), the bound the CP's count already lived with. Anything
// else is ignored without a word: the request is decided as if it named
// nothing, and says nothing of whether the cid exists or whose it is.
func (h *Hub) replace(p auth.Principal, req *wire.ConnectionCreateRequest, tab *tabRef) {
	if req.Replaces == "" {
		return
	}
	if f := h.beforeReplace.Load(); f != nil {
		(*f)(req.Replaces)
	}
	h.mu.Lock()
	c := h.conns[req.Replaces]
	ok := c != nil && (!c.established || c.orphan || time.Now().Before(c.replaceUntil)) &&
		c.userID == p.User.ID && c.sid == p.Session.SID &&
		c.tabID == tab.tabID() && c.jkt == tab.key() &&
		c.machineID == req.MachineID && c.resource == req.Resource && c.shareID == req.ShareID
	if ok {
		delete(h.conns, req.Replaces)
	}
	h.mu.Unlock()
	if ok {
		h.revokePermits(c.machineID, []string{c.jti})
	}
}

// relayFor is the relay allowance's decision for userID's new connection
// from pool (ADR-0006 Appendix C.7; ADR-0015 §8.4): over that pool's
// allowance, or while the meter fails closed, the connection gets STUN
// only and says why; a relay-only one is refused, before any permit is
// minted. The pool is the caller's, from the connection's authorisation:
// Own for the user's own machine, Shared for a connection through a share;
// nothing in the request chooses it. false: it answered.
func (h *Hub) relayFor(w http.ResponseWriter, r *http.Request, userID string, pool turn.Pool, transport string) (relay.State, bool) {
	relayState, problem, err := h.relayDecision(r.Context(), userID, pool, transport)
	if err != nil {
		httpx.Internal(w, r, err)
		return relayState, false
	}
	if problem != "" {
		httpx.Problem(w, problem)
		return relayState, false
	}
	return relayState, true
}

// relayDecision is relayFor's decision, also taken for a restart's fresh
// servers (ADR-0017 §8): the allowance's state, and the problem a
// relay-only connection gets instead ("" when it may go on).
func (h *Hub) relayDecision(ctx context.Context, userID string, pool turn.Pool, transport string) (relay.State, string, error) {
	relayState := relay.OK
	if h.turn.RelayAvailable() {
		var err error
		if relayState, err = h.relay.Decide(ctx, userID, pool); err != nil {
			return relayState, "", err
		}
	}
	if transport == string(protocol.TransportRelay) {
		switch {
		case !h.turn.RelayAvailable() || relayState == relay.Unavailable:
			return relayState, "unavailable", nil // relay-only without a relay cannot work
		case relayState == relay.Exhausted:
			return relayState, "relay_exhausted", nil
		}
	}
	return relayState, "", nil
}

// iceFor mints the connection's ICE servers once its permit exists: STUN
// only, with the reason, under relayFor's refusal; else TURN credentials
// under userID's handle of pool, charged to that pool (ADR-0006 §3.6: a
// guest spends the guest's own quota; ADR-0015 §8.4: the guest's shared
// pool, never the one their own machines use). false: it answered.
func (h *Hub) iceFor(w http.ResponseWriter, r *http.Request, userID string, pool turn.Pool, machineID, transport string,
	relayState relay.State) ([]wire.ICEServer, string, bool) {
	ice, note, problem, err := h.mintICE(r.Context(), userID, pool, machineID, transport, relayState)
	if err != nil {
		httpx.Internal(w, r, err)
		return nil, "", false
	}
	if problem != "" {
		httpx.Problem(w, problem)
		return nil, "", false
	}
	return ice, note, true
}

// mintICE is iceFor's work, also done for a restart's fresh servers, which
// are charged as a new connection's (ADR-0017 §8): the servers, the note,
// and the problem the caller gets instead ("" when none).
func (h *Hub) mintICE(ctx context.Context, userID string, pool turn.Pool, machineID, transport string,
	relayState relay.State) ([]wire.ICEServer, string, string, error) {
	switch relayState {
	case relay.Exhausted:
		return h.turn.STUN(), "exhausted", "", nil
	case relay.Unavailable:
		return h.turn.STUN(), "unavailable", "", nil
	}
	ice, err := h.turn.ICEServers(userID, machineID, pool)
	if errors.Is(err, turn.ErrLimited) {
		return nil, "", "rate_limited", nil
	}
	if err == nil && h.turn.RelayAvailable() {
		// The handle is recorded before the credential leaves: a
		// credential whose usage could not be charged is never handed out.
		err = h.relay.Minted(ctx, userID, pool, transport == string(protocol.TransportRelay))
	}
	if err != nil {
		return nil, "", "", err
	}
	return ice, "", "", nil
}

// opActions is the permit action of each operation kind: the document's
// kind, so a permit minted for one kind never covers another's document
// (the engine compares act with the document's kind, ADR-0002 §8.2).
var opActions = map[string]protocol.Action{
	"terminal.create": protocol.ActTerminalCreate,
	"terminal.stop":   protocol.ActTerminalStop,
	"terminal.rename": protocol.ActTerminalRename,
	"app.create":      protocol.ActAppCreate,
	"app.delete":      protocol.ActAppDelete,
	"app.rename":      protocol.ActAppRename,
	"app.discover":    protocol.ActAppDiscover,
}

// opTarget reads the key, kind and target of a decoded operation document.
func opTarget(doc any) (key, kind string, target wire.Ref) {
	switch d := doc.(type) {
	case *wire.TerminalCreate:
		return d.Key, d.Kind, d.Target
	case *wire.TerminalStop:
		return d.Key, d.Kind, d.Target
	case *wire.AppCreate:
		return d.Key, d.Kind, d.Target
	case *wire.AppDelete:
		return d.Key, d.Kind, d.Target
	case *wire.TerminalRename:
		return d.Key, d.Kind, d.Target
	case *wire.AppRename:
		return d.Key, d.Kind, d.Target
	case *wire.AppDiscover:
		return d.Key, d.Kind, d.Target
	}
	return "", "", wire.Ref{}
}

// createOperation is POST /v1/operations: parse the document with the
// operation schema, authorise, mint the operation permit over the exact
// bytes, relay those bytes unchanged, and answer 202 {key}; results come
// over the session's signaling sockets.
func (h *Hub) createOperation(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "operation.create.request")
	if !ok {
		return
	}
	req := v.(*wire.OperationCreateRequest)
	ctx, now := r.Context(), time.Now()
	raw, err := protocol.DecodeBase64URL(req.Request)
	if err != nil {
		httpx.Problem(w, "bad_request")
		return
	}
	doc, err := wire.Decode(wire.ChanOperation, "", raw)
	if err != nil {
		httpx.Problem(w, "bad_request")
		return
	}
	key, kind, target := opTarget(doc)
	t, err := h.az.Authorize(ctx, p, authz.MachineOperate, authz.Machine(req.MachineID))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	resource := target.ID
	if strings.HasSuffix(kind, ".create") || kind == "app.discover" {
		if target.Kind != "machine" || target.ID != req.MachineID {
			httpx.Problem(w, "bad_request")
			return
		}
	} else if k, err := h.resourceKind(ctx, req.MachineID, target.ID); err != nil {
		httpx.Internal(w, r, err)
		return
	} else if k != target.Kind {
		httpx.NotFound(w)
		return
	}
	if !h.opsUser.Allow(p.User.ID, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	a := h.engine(req.MachineID)
	if a == nil {
		httpx.Problem(w, "unavailable")
		return
	}
	// app.discover's answer comes back sealed in operation.result, which
	// only a session at the discovery version may carry (ADR-0004 §4.4).
	if kind == "app.discover" && !a.discovery() {
		httpx.Problem(w, "engine_outdated")
		return
	}
	issued, err := h.signer.IssueOperation(ctx, p, t, signing.OperationRequest{
		Resource: resource, Action: opActions[kind], OpKey: key, Request: raw,
	}, h.now())
	if errors.Is(err, signing.ErrNotAllowed) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	requestID := ulidNow()
	o := &op{requestID: requestID, machineID: req.MachineID, key: key, jti: issued.PermitID, sid: p.Session.SID,
		sealed: kind == "app.discover"}
	h.addOp(o)
	if !h.sessionLive(ctx, p) {
		h.dropOp(o)
		httpx.Problem(w, "unauthenticated")
		return
	}
	if f := h.beforeOpSend.Load(); f != nil {
		(*f)(a)
	}
	// The exact bytes, as the strict base64url of what arrived.
	if !a.p.send(&wire.OperationRequestMsg{Envelope: wire.Envelope{ID: requestID},
		Request: protocol.EncodeBase64URL(raw), Permit: issued.Permit}) {
		h.dropOp(o)
		httpx.Problem(w, "unavailable")
		return
	}
	h.capOps(o)
	httpx.Reply(w, r, http.StatusAccepted, "operation.create.response", wire.OperationCreateResponse{Key: key})
}

// sessionLive closes the race with sign-out (review control-live 1, N5): a
// connection or operation stored after SessionRevoked scanned would
// otherwise live until the next lease check. It runs after the record is
// stored, so either the scan sees the record or this check sees the
// sign-out.
func (h *Hub) sessionLive(ctx context.Context, p auth.Principal) bool {
	_, err := h.db.LiveSessionBySID(ctx, p.Session.SID, h.now())
	return err == nil
}

// addOp stores an operation's route, before the request is sent: the
// engine may answer at once.
func (h *Hub) addOp(o *op) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.opSeq++
	o.seq = h.opSeq
	h.ops[o.routeKey()] = o
}

func (h *Hub) dropOp(o *op) {
	h.mu.Lock()
	delete(h.ops, o.routeKey())
	h.mu.Unlock()
}

// capOps holds o's session to OpsPerSession routes once o was sent. The
// route dropped is, in this order: the oldest resend (a route with an
// older one for the same machine and key: the engine pushes its final
// result to the first); the oldest route of another operation than o's;
// the oldest route. Never o. The dropped route's permit is revoked on the
// host at once, since sign-out no longer finds it.
func (h *Hub) capOps(o *op) {
	h.mu.Lock()
	opOf := func(x *op) string { return x.machineID + "/" + x.key }
	first := map[string]uint64{} // operation → the seq of its first route
	var mine []*op
	for _, x := range h.ops {
		if x.sid != o.sid {
			continue
		}
		mine = append(mine, x)
		if s, ok := first[opOf(x)]; !ok || x.seq < s {
			first[opOf(x)] = x.seq
		}
	}
	if len(mine) <= OpsPerSession {
		h.mu.Unlock()
		return
	}
	var resend, other, oldest *op
	older := func(a, b *op) bool { return b == nil || a.seq < b.seq }
	for _, x := range mine {
		if x == o {
			continue
		}
		if older(x, oldest) {
			oldest = x
		}
		if first[opOf(x)] != x.seq && older(x, resend) {
			resend = x
		}
		if opOf(x) != opOf(o) && older(x, other) {
			other = x
		}
	}
	victim := resend
	if victim == nil {
		victim = other
	}
	if victim == nil {
		victim = oldest
	}
	delete(h.ops, victim.routeKey())
	h.mu.Unlock()
	h.revokePermits(victim.machineID, []string{victim.jti})
}

// operationResult routes an engine's result by (machine, request_id) to the
// request, then to the sockets of the session that asked. reason goes to
// the audit only and is never copied into anything relayed.
//
// Nothing is kept once relayed: a page that missed a result (its socket
// was reconnecting, the engine's control session was down) resends the same
// document under the same key, and the engine answers from its operation
// log (ADR-0004 §3.4). A final result for a key therefore also ends the
// session's other routes for that key on that machine, the resends. A
// key-less final (a refusal before the engine read the key: every slot
// busy, a permit refused) speaks only for its own request: it ends only
// its route, and is not relayed while another route for the key remains,
// since that route carries the operation's outcome.
func (h *Hub) operationResult(ctx context.Context, a *engineSession, m *wire.OperationResult) {
	k := a.machineID + "/" + m.RequestID
	h.mu.Lock()
	o := h.ops[k]
	superseded := false
	if o != nil && (m.State == "succeeded" || m.State == "failed") {
		delete(h.ops, k)
		for k2, x := range h.ops {
			if x.machineID != o.machineID || x.sid != o.sid || x.key != o.key {
				continue
			}
			if m.Key == o.key {
				delete(h.ops, k2)
			} else {
				superseded = true
			}
		}
	}
	var socks []*browserSession
	if o != nil {
		for b := range h.browsers {
			// A tab's socket carries no operation.result (ADR-0014 §5.2).
			if b.tab == nil && b.p0.Session.SID == o.sid {
				socks = append(socks, b)
			}
		}
	}
	h.mu.Unlock()
	if o == nil || (m.Key != "" && m.Key != o.key) {
		return
	}
	if o.wait != nil {
		// The control plane's own operation: its result goes to the
		// caller waiting on it, never to a socket.
		if m.State == "succeeded" || m.State == "failed" {
			select {
			case o.wait <- m:
			default:
			}
		}
		if m.Reason != "" {
			h.audit(ctx, audit.Event{Type: audit.PermitRejectedByHost, MachineID: a.machineID, SessionSID: o.sid, Reason: m.Reason})
		}
		return
	}
	if m.Reason != "" {
		h.audit(ctx, audit.Event{Type: audit.PermitRejectedByHost, MachineID: a.machineID, SessionSID: o.sid, Reason: m.Reason})
	}
	if superseded {
		return
	}
	out := &wire.BrowserOperationResult{Envelope: env(), MachineID: a.machineID, Key: o.key, OpID: m.OpID,
		State: m.State, Target: m.Target, Error: m.Error}
	// A sealed answer is relayed as it came, and only for the app.discover
	// it answers: the CP cannot read it, and keeps nothing of it.
	if o.sealed {
		out.Sealed = m.Sealed
	}
	for _, b := range socks {
		b.p.send(out)
	}
}

// listMachines is GET /v1/machines: the tenant's machines with presence.
func (h *Hub) listMachines(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	t, err := h.az.Authorize(r.Context(), p, authz.TenantRead, authz.Tenant(p.Tenant.ID))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	ms, err := h.db.MachinesByTenant(r.Context(), t.Tenant.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	out := wire.MachineListResponse{Machines: make([]wire.MachineSummary, 0, len(ms))}
	for _, m := range ms {
		s := wire.MachineSummary{MachineID: m.ID, Alias: m.Alias, Status: m.Status, KeyVersion: m.KeyVersion,
			Online: h.Online(m.ID), EngineVersion: m.EngineVersion}
		if m.LastSeenAt != nil {
			ms := m.LastSeenAt.UnixMilli()
			s.LastSeen = &ms
		}
		out.Machines = append(out.Machines, s)
	}
	httpx.Reply(w, r, http.StatusOK, "machine.list.response", out)
}

// listResources is GET /v1/machines/{machine_id}/resources: the stored
// view. Before the machine's first snapshot there is none (409
// not_reported, distinct from unavailable, which is an outage).
func (h *Hub) listResources(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	id := r.PathValue("machine_id")
	if _, err := h.az.Authorize(r.Context(), p, authz.MachineRead, authz.Machine(id)); err != nil {
		if errors.Is(err, authz.ErrNotFound) {
			httpx.NotFound(w)
		} else {
			httpx.Internal(w, r, err)
		}
		return
	}
	inv, err := h.db.InventoryOf(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		httpx.Problem(w, "not_reported")
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "resource.list.response", struct {
		MachineID string          `json:"machine_id"`
		StateID   string          `json:"state_id"`
		Seq       uint64          `json:"seq"`
		Resources json.RawMessage `json:"resources"`
		Unknown   json.RawMessage `json:"unknown"`
	}{id, inv.StateID, inv.Seq, inv.Resources, inv.Unknown})
}

// revokeMachine is POST /v1/machines/{machine_id}/revoke (ADR-0002 §10,
// §11): the owner removes a machine for good. The body is empty; a live
// session suffices, with no step-up (ADR-0007 §3.3: containment stays one
// click away); anyone but the owner gets the uniform not_found. Revoked, the machine's epoch is raised, its
// connections end (the browsers get connection.closed revoked), its engine
// is closed with 4010 and its key is refused from then on. A second
// revoke answers 204 and changes nothing.
func (h *Hub) revokeMachine(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !httpx.EmptyBody(w, r, "machine.revoke.request") {
		return
	}
	ctx, id := r.Context(), r.PathValue("machine_id")
	t, err := h.az.Authorize(ctx, p, authz.MachineRemove, authz.Machine(id))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	changed, err := h.db.RevokeMachine(ctx, id, h.now(), audit.Event{Type: audit.MachineRevoked, ActorID: p.User.ID,
		TenantID: t.Tenant.ID, SessionSID: p.Session.SID, ClientIP: ip})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if changed {
		h.MachineChanged(ctx, id)
	}
	w.WriteHeader(http.StatusNoContent)
}

// renameMachine is POST /v1/machines/{machine_id}/rename: the owner gives
// a machine another alias. The alias is the control plane's own: the
// engine is never told it, so this works while the machine is offline,
// and nothing is closed or re-keyed. A live session suffices, with no
// step-up (a name grants nothing). Anyone but the owner, and a removed
// machine, get the uniform not_found (authz.MachineRename needs an active
// machine; RenameMachine checks it again in its transaction). Another
// active machine's alias, compared as the engine compares names, is 409
// alias_taken and changes nothing. A rename is audited (machine.renamed,
// with the old and the new alias); the machine notices keep the alias the
// machine had at its confirmation. Renames count against the user's
// operation rate (opsUser): past it, 429 rate_limited. It answers 204.
func (h *Hub) renameMachine(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "machine.rename.request")
	if !ok {
		return
	}
	alias := v.(*wire.MachineRenameRequest).Alias
	if strings.TrimSpace(alias) == "" {
		httpx.Problem(w, "bad_request") // a blank name is no name
		return
	}
	ctx, id := r.Context(), r.PathValue("machine_id")
	t, err := h.az.Authorize(ctx, p, authz.MachineRename, authz.Machine(id))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	// Renames share the user's operation budget: each one is an audit
	// row, so two names in turn cannot grow the trail without bound.
	now := h.now()
	if !h.opsUser.Allow(p.User.ID, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	_, err = h.db.RenameMachine(ctx, id, t.Tenant.ID, alias, now, audit.Event{Type: audit.MachineRenamed,
		ActorID: p.User.ID, SessionSID: p.Session.SID, ClientIP: ip})
	switch {
	case errors.Is(err, store.ErrNotFound):
		httpx.NotFound(w) // removed since it was authorised
	case errors.Is(err, store.ErrAliasTaken):
		httpx.Problem(w, "alias_taken")
	case err != nil:
		httpx.Internal(w, r, err)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}
