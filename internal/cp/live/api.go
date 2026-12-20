// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

// The user is checked before anything is looked up, charged or minted: a page
// left open for another user gets no permit, no TURN credential, no word of the machine.
func (h *Hub) createConnection(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "connection.create.request")
	if !ok {
		return
	}
	h.connect(w, r, p, v.(*wire.ConnectionCreateRequest), nil)
}

func (h *Hub) connect(w http.ResponseWriter, r *http.Request, p auth.Principal, req *wire.ConnectionCreateRequest, tab *tabRef) {
	if req.UserID != p.User.ID {
		httpx.Problem(w, "user_mismatch")
		return
	}
	// The replaced attempt stops counting first: a relay fallback or reconnect would
	// otherwise find the one it gave up still held.
	h.replace(p, req, tab)
	if req.ShareID != "" {
		// A guest's connection: only under the share it names, never the owner's decision.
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
	if !h.connectsUser.Allow(p.User.ID, now) || !h.connectsMachine.Allow(req.MachineID, now) ||
		!h.connectsResource.Allow(p.User.ID+"/"+req.Resource, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	// The pool comes from the authorisation, never from the request.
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
	// An end or a re-key that scanned before the record was stored is seen here.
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

// Only the caller's own attempt that never connected, or that a restart may have
// failed to bring back, is ended; a live page's connection never is. Anything else
// is ignored silently, revealing nothing of whether the cid exists or whose it is.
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

// The pool is the caller's, from the authorisation; nothing in the request chooses it.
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
			return relayState, "unavailable", nil
		case relayState == relay.Exhausted:
			return relayState, "relay_exhausted", nil
		}
	}
	return relayState, "", nil
}

// A guest spends their own shared pool, never the one their own machines use.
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

// The engine compares act with the document's kind, so a permit for one kind
// never covers another's document.
var opActions = map[string]protocol.Action{
	"terminal.create": protocol.ActTerminalCreate,
	"terminal.stop":   protocol.ActTerminalStop,
	"terminal.rename": protocol.ActTerminalRename,
	"app.create":      protocol.ActAppCreate,
	"app.delete":      protocol.ActAppDelete,
	"app.rename":      protocol.ActAppRename,
	"app.discover":    protocol.ActAppDiscover,
	"machine.update":  protocol.ActMachineUpdate,
	"labels.key":      protocol.ActLabelsKey,
}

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
	case *wire.MachineUpdate:
		return d.Key, d.Kind, d.Target
	case *wire.LabelsKey:
		return d.Key, d.Kind, d.Target
	}
	return "", "", wire.Ref{}
}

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
	if strings.HasSuffix(kind, ".create") || kind == "app.discover" || kind == "machine.update" || kind == "labels.key" {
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
	// The one version this control plane asks for is the release it offers: the deploy's
	// engine_release, else its own release version. The release steps put the control plane
	// on a release before any machine takes its engine.
	if u, ok := doc.(*wire.MachineUpdate); ok && (h.engineRelease == "" || u.Args.Version != h.engineRelease) {
		httpx.Problem(w, "bad_request")
		return
	}
	if !h.opsUser.Allow(p.User.ID, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	// Counted once relayed (below): a request refused here or never sent does not use up the
	// machine's allowance. This check only refuses early.
	if kind == "machine.update" && h.updatesMachine.Exceeded(req.MachineID, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	a := h.engine(req.MachineID)
	if a == nil {
		httpx.Problem(w, "unavailable")
		return
	}
	// app.discover's answer comes back sealed in operation.result, which
	// only a session at the discovery version may carry.
	if kind == "app.discover" && !a.discovery() {
		httpx.Problem(w, "engine_outdated")
		return
	}
	if kind == "machine.update" && !a.updatable() {
		httpx.Problem(w, "engine_outdated")
		return
	}
	if kind == "labels.key" && !a.labels() {
		httpx.Problem(w, "engine_outdated")
		return
	}
	// A document the engine's session would refuse (sealed arguments to an engine below 8) is
	// never sent: the page learns to send what that engine reads.
	if _, err := wire.ValidateOperationAt(raw, a.proto); err != nil {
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
		sealed: kind == "app.discover" || kind == "labels.key"}
	h.addOp(o)
	if !h.sessionLive(ctx, p) {
		h.dropOp(o)
		httpx.Problem(w, "unauthenticated")
		return
	}
	if f := h.beforeOpSend.Load(); f != nil {
		(*f)(a)
	}
	msg := &wire.OperationRequestMsg{Envelope: wire.Envelope{ID: requestID},
		Request: protocol.EncodeBase64URL(raw), Permit: issued.Permit}
	if problem := h.sendOp(a, kind, req.MachineID, now, msg); problem != "" {
		h.dropOp(o)
		httpx.Problem(w, problem)
		return
	}
	h.capOps(o)
	httpx.Reply(w, r, http.StatusAccepted, "operation.create.response", wire.OperationCreateResponse{Key: key})
}

// A machine.update is counted against the machine's allowance only once sent, with the check,
// the send and the count under one lock so that concurrent requests cannot pass the limit.
func (h *Hub) sendOp(a *engineSession, kind, machineID string, now time.Time, msg *wire.OperationRequestMsg) string {
	if kind != "machine.update" {
		if !a.p.send(msg) {
			return "unavailable"
		}
		return ""
	}
	h.updateSend.Lock()
	defer h.updateSend.Unlock()
	if h.updatesMachine.Exceeded(machineID, now) {
		return "rate_limited"
	}
	if !a.p.send(msg) {
		return "unavailable"
	}
	h.updatesMachine.Add(machineID, now)
	return ""
}

// Runs after the record is stored, so either the sign-out scan sees the record
// or this check sees the sign-out.
func (h *Hub) sessionLive(ctx context.Context, p auth.Principal) bool {
	_, err := h.db.LiveSessionBySID(ctx, p.Session.SID, h.now())
	return err == nil
}

// Stored before the request is sent: the engine may answer at once.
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

// Never drops o. A dropped route's permit is revoked at once, since sign-out no
// longer finds it.
func (h *Hub) capOps(o *op) {
	h.mu.Lock()
	opOf := func(x *op) string { return x.machineID + "/" + x.key }
	first := map[string]uint64{}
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

// reason goes to the audit only, never into anything relayed. A key-less final
// speaks only for its own request and is not relayed while another route for the
// key remains, since that route carries the outcome.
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
	// The CP cannot read a sealed answer and keeps nothing of it.
	if o.sealed {
		out.Sealed = m.Sealed
	}
	for _, b := range socks {
		b.p.send(out)
	}
}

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

// No step-up: containment stays one click away.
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

func (h *Hub) renameMachine(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "machine.rename.request")
	if !ok {
		return
	}
	alias := v.(*wire.MachineRenameRequest).Alias
	if strings.TrimSpace(alias) == "" {
		httpx.Problem(w, "bad_request")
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
	// Each rename is an audit row, so renames share the operation budget to keep the
	// trail bounded.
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
		httpx.NotFound(w)
	case errors.Is(err, store.ErrAliasTaken):
		httpx.Problem(w, "alias_taken")
	case err != nil:
		httpx.Internal(w, r, err)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}
