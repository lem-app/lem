// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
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
	req := v.(*wire.ConnectionCreateRequest)
	if req.Sessions {
		h.connectList(w, r, p, req)
		return
	}
	h.connect(w, r, p, req, nil)
}

func (h *Hub) connect(w http.ResponseWriter, r *http.Request, p auth.Principal, req *wire.ConnectionCreateRequest, tab *tabRef) {
	if req.UserID != p.User.ID {
		httpx.Problem(w, "user_mismatch")
		return
	}
	// The replaced attempt stops counting first: a relay fallback or reconnect would
	// otherwise find the one it gave up still held.
	h.replace(p, req, req.Resource, tab)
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
	a := h.engine(req.MachineID)
	if a == nil {
		httpx.Problem(w, "unavailable")
		return
	}
	if !h.allowConnect(p.User.ID, req, turn.Own, now) {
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
	c := &conn{cid: issued.CID, jti: issued.PermitID, machineID: req.MachineID,
		permit: issued.Permit, transport: req.Transport, ice: ice, created: now, resource: req.Resource,
		holder: &person{identity: tab.identity(p)}}
	h.mu.Lock()
	h.conns[issued.CID] = c
	h.mu.Unlock()
	if !h.sessionLive(ctx, p) {
		h.forget(issued.CID)
		h.revokePermits(req.MachineID, []string{issued.PermitID})
		httpx.Problem(w, "unauthenticated")
		return
	}
	// A removal, an end or a re-key that scanned before the record was stored is seen here.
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

// Only the caller's own attempt that never connected, or that a restart may have
// failed to bring back, is ended; a live page's connection never is. Anything else
// is ignored silently, revealing nothing of whether the cid exists or whose it is.
func (h *Hub) replace(p auth.Principal, req *wire.ConnectionCreateRequest, resource string, tab *tabRef) {
	if req.Replaces == "" {
		return
	}
	if f := h.beforeReplace.Load(); f != nil {
		(*f)(req.Replaces)
	}
	h.mu.Lock()
	c := h.conns[req.Replaces]
	ok := c != nil && (!c.established || c.holder.orphaned() || time.Now().Before(c.replaceUntil)) &&
		c.holder.is(tab.identity(p)) && c.machineID == req.MachineID && c.resource == resource && c.shareID == req.ShareID
	if ok {
		delete(h.conns, req.Replaces)
	}
	h.mu.Unlock()
	if ok {
		h.revokePermits(c.machineID, []string{c.jti})
	}
}

// A machine's guests share one allowance, apart from its owner's. A request any limit refuses is
// counted in none: the longer window of another would outlast the refusal.
func (h *Hub) allowConnect(userID string, req *wire.ConnectionCreateRequest, pool turn.Pool, now time.Time) bool {
	resource, machine := userID+"/"+req.Resource, req.MachineID+"/"+string(pool)
	h.connectSpend.Lock()
	defer h.connectSpend.Unlock()
	if h.connectsUser.Exceeded(userID, now) || h.connectsResource.Exceeded(resource, now) || h.connectsMachine.Exceeded(machine, now) {
		return false
	}
	h.connectsUser.Add(userID, now)
	h.connectsResource.Add(resource, now)
	h.connectsMachine.Add(machine, now)
	return true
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
		if problem == "rate_limited" {
			// The mint limit clears only as its window moves: the page waits that long instead of
			// spending its reconnects against it.
			rateLimited(w, h.turn.LimitedFor(userID, machineID, pool))
			return nil, "", false
		}
		httpx.Problem(w, problem)
		return nil, "", false
	}
	return ice, note, true
}

func rateLimited(w http.ResponseWriter, wait time.Duration) {
	w.Header().Set("Retry-After", strconv.Itoa(int((wait+time.Second-1)/time.Second)))
	httpx.Problem(w, "rate_limited")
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

// The control plane relays an operation sealed under the machine's secret, which it is never sent
// and does not ask for, and the machine answers it sealed and signed. So what it sees and keeps is
// that an operation was asked of a machine and when, not which. That is no wall against a control
// plane that cheats: the permit it signs decides who is given the secret. It mints a permit to relay those bytes to a machine of the user's, and keeps its rate
// limit. An engine below the sealed version reads no sealed operation: it is sent machine.update
// alone, in the clear, so that it can be brought up to one that does.
func (h *Hub) createOperation(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.DecodeLimit(w, r, "operation.create.request", maxOperationBody)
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
	t, err := h.az.Authorize(ctx, p, authz.MachineOperate, authz.Machine(req.MachineID))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	// It ends every terminal of the machine: a stolen cookie alone must not do it.
	if req.Recent && !h.fresh(p.Session) {
		httpx.Problem(w, "reauth_required")
		return
	}
	if !h.opsFor(req.Lock).Allow(p.User.ID, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	a := h.engine(req.MachineID)
	if a == nil {
		httpx.Problem(w, "unavailable")
		return
	}
	if req.Recent && a.proto < wire.VersionTerminals {
		httpx.Problem(w, "engine_outdated")
		return
	}
	or := signing.OperationRequest{Resource: req.MachineID, Action: protocol.ActMachineOperate, OpKey: req.Key, Request: raw}
	if req.Recent {
		or.Action = protocol.ActMachineOperateRecent
	}
	update := !a.sealed()
	if update {
		if problem := h.clearUpdate(a, req, raw, now); problem != "" {
			httpx.Problem(w, problem)
			return
		}
		or.Action = protocol.ActMachineUpdate
	} else if len(raw) != protocol.OpRequestLen {
		httpx.Problem(w, "bad_request")
		return
	}
	issued, err := h.signer.IssueOperation(ctx, p, t, or, h.now())
	if errors.Is(err, signing.ErrNotAllowed) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	requestID := ulidNow()
	o := &op{requestID: requestID, machineID: req.MachineID, key: req.Key, jti: issued.PermitID, sid: p.Session.SID, clear: update, readsLock: req.Lock != ""}
	h.addOp(o)
	if !h.sessionLive(ctx, p) {
		h.dropOp(o)
		httpx.Problem(w, "unauthenticated")
		return
	}
	if f := h.beforeOpSend.Load(); f != nil {
		(*f)(a)
	}
	msg := &wire.OperationRequestMsg{Envelope: wire.Envelope{ID: requestID}, Request: req.Request, Permit: issued.Permit, Lock: a.lock(req.Lock)}
	if problem := h.sendOp(a, update, req.MachineID, now, msg); problem != "" {
		h.dropOp(o)
		httpx.Problem(w, problem)
		return
	}
	h.capOps(o)
	httpx.Reply(w, r, http.StatusAccepted, "operation.create.response", wire.OperationCreateResponse{Key: req.Key})
}

// What an engine below the sealed version may be sent: machine.update in the clear, under the key
// the request names, to the one release this control plane offers, and a few times a machine.
func (h *Hub) clearUpdate(a *engineSession, req *wire.OperationCreateRequest, raw []byte, now time.Time) string {
	if !a.updatable() {
		return "engine_outdated"
	}
	doc, err := wire.DecodeOperationAt(raw, a.proto)
	offered := h.engineRelease()
	u, ok := doc.(*wire.MachineUpdate)
	switch {
	case err != nil || !ok:
		// A page that sealed an operation for this machine: it cannot run one until it updates.
		return "engine_outdated"
	case u.Key != req.Key || u.Target != (wire.Ref{Kind: "machine", ID: req.MachineID}):
		return "bad_request"
	// The one version this control plane asks for is the release it offers
	// (server.EngineRelease). The control plane is on a release before any machine takes its engine.
	case offered == "" || u.Args.Version != offered:
		return "bad_request"
	// Counted once relayed (sendOp): a request refused here or never sent does not use up the
	// machine's allowance. This check only refuses early.
	case h.updatesMachine.Exceeded(req.MachineID, now):
		return "rate_limited"
	}
	return ""
}

// A machine.update is counted against the machine's allowance only once sent, with the check,
// the send and the count under one lock so that concurrent requests cannot pass the limit.
func (h *Hub) sendOp(a *engineSession, update bool, machineID string, now time.Time, msg *wire.OperationRequestMsg) string {
	if !update {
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

// The sealed request, padded to its one size, in base64url.
const maxOperationBody = 64 << 10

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

// reason goes to the audit only, never into anything relayed. The control plane relays the
// sealed reply as it came, under the key its request named, and keeps nothing of it: it can
// neither read it nor tell success from failure.
func (h *Hub) operationResult(ctx context.Context, a *engineSession, m *wire.OperationResult) {
	k := a.machineID + "/" + m.RequestID
	h.mu.Lock()
	o := h.ops[k]
	if o != nil && (o.secret || o.lock || (o.clear && m.Key != o.key)) {
		o = nil
	}
	// An answer in the clear may report progress before its end: the route stays until the end.
	// A sealed request has its one reply.
	end := m.State == "succeeded" || m.State == "failed"
	if o != nil && ((!o.clear && o.wait == nil) || end) {
		delete(h.ops, k)
	}
	var socks []*browserSession
	if o != nil && o.wait == nil {
		for b := range h.browsers {
			if b.tab == nil && b.p0.Session.SID == o.sid {
				socks = append(socks, b)
			}
		}
	}
	h.mu.Unlock()
	if o == nil {
		return
	}
	if m.Reason != "" {
		h.audit(ctx, audit.Event{Type: audit.PermitRejectedByHost, MachineID: a.machineID, SessionSID: o.sid, Reason: m.Reason})
	}
	if o.wait != nil {
		if !end {
			return
		}
		select {
		case o.wait <- m:
		default:
		}
		return
	}
	var out *wire.BrowserOperationResult
	switch {
	case o.clear:
		out = &wire.BrowserOperationResult{Envelope: env(), MachineID: a.machineID, Key: o.key, OpID: m.OpID,
			State: m.State, Target: m.Target, Error: m.Error}
	// No answer, but what the browser can do before it asks again.
	case m.Sealed == "" && m.Lock != "" && o.readsLock:
		out = &wire.BrowserOperationResult{Envelope: env(), MachineID: a.machineID, Key: o.key, Lock: m.Lock}
	// Only a sealed, signed reply answers a sealed request: the browser opens no other.
	case m.Sealed == "":
		return
	default:
		out = &wire.BrowserOperationResult{Envelope: env(), MachineID: a.machineID, Key: o.key, Sealed: m.Sealed, Sig: m.Sig}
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
	// Only for a page that asks: one loaded before there was a removed_by refuses the whole list over it.
	var left map[string]bool
	if r.URL.Query().Get("removed_by") == "1" {
		if left, err = h.db.MachinesRemovedByThemselves(r.Context(), t.Tenant.ID); err != nil {
			httpx.Internal(w, r, err)
			return
		}
	}
	asksHeld, asksKeys := r.URL.Query().Get("held") == "1", r.URL.Query().Get("keys") == "1"
	asksOutdated := r.URL.Query().Get("outdated") == "1"
	out := wire.MachineListResponse{Machines: make([]wire.MachineSummary, 0, len(ms))}
	for _, m := range ms {
		a := h.engine(m.ID)
		s := wire.MachineSummary{MachineID: m.ID, Alias: m.Alias, Status: m.Status, KeyVersion: m.KeyVersion,
			Online: a != nil, EngineVersion: m.EngineVersion, Outdated: asksOutdated && a != nil && a.outdated}
		if m.LastSeenAt != nil {
			ms := m.LastSeenAt.UnixMilli()
			s.LastSeen = &ms
		}
		if asksHeld && m.Status == "active" {
			if s.Held, err = h.db.HeldAsCopy(r.Context(), m.TenantID, m.ID); err != nil {
				httpx.Internal(w, r, err)
				return
			}
		}
		if asksKeys && m.Status == "active" {
			// A key that this release cannot name is one that no machine of the account's can be told.
			if key, err := protocol.ParseMachineKey(protocol.KeyAlgEd25519, m.PublicKey); err == nil {
				id := key.ID()
				s.Key = &wire.MachineKeyID{Alg: protocol.KeyAlgEd25519, KeyID: protocol.EncodeBase64URL(id[:])}
			}
		}
		if left[m.ID] {
			s.RemovedBy = store.RemovedByMachine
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
	res := wire.ResourceListResponse{MachineID: id, StateID: inv.StateID, Seq: inv.Seq}
	if err := errors.Join(json.Unmarshal(inv.Resources, &res.Resources), json.Unmarshal(inv.Unknown, &res.Unknown)); err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if a := h.engine(id); a != nil && r.URL.Query().Get("terminals") == "1" {
		res.TerminalsLack = a.lackOfTerminals()
	}
	if r.URL.Query().Get("machines") == "1" {
		if err := h.between(r.Context(), &res); err != nil {
			httpx.Internal(w, r, err)
			return
		}
	} else {
		res.Resources = slices.DeleteFunc(res.Resources, func(it wire.InventoryItem) bool { return it.Ref.Kind == string(protocol.KindService) })
		res.Unknown = slices.DeleteFunc(res.Unknown, func(ref wire.Ref) bool { return ref.Kind == string(protocol.KindService) })
	}
	if r.URL.Query().Get("names") != "1" {
		// For a page that did not ask: one loaded before there were sealed names refuses the whole
		// list over a member it does not know.
		for i := range res.Resources {
			res.Resources[i].Name = ""
		}
	} else if b, err := json.Marshal(res); err == nil {
		// What the machine fitted into its report has more beside it here, which only the control
		// plane knows of: what came back after a new state_id, and what did not.
		wire.LeaveOffNames(res.Resources, len(b)-protocol.MaxEnvelopeBytes)
	}
	httpx.Reply(w, r, http.StatusOK, "resource.list.response", res)
}

// A query that is not exactly last_seen is refused: what was sent as a condition never counts as none.
func unseenSince(query string) (time.Time, bool) {
	q, err := url.ParseQuery(query)
	if err != nil || len(q) != 1 || len(q["last_seen"]) != 1 {
		return time.Time{}, false
	}
	ms, err := strconv.ParseUint(q.Get("last_seen"), 10, 63)
	return time.UnixMilli(int64(ms)), err == nil
}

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
	// A removed machine must be added again by hand, and loses its lock: a stolen cookie alone must not do it.
	if !h.fresh(p.Session) {
		httpx.Problem(w, "reauth_required")
		return
	}
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	ev := audit.Event{Type: audit.MachineRevoked, ActorID: p.User.ID, TenantID: t.Tenant.ID,
		SessionSID: p.Session.SID, ClientIP: ip}
	if r.URL.RawQuery == "" {
		_, err = h.db.RevokeMachine(ctx, id, h.now(), ev)
	} else {
		lastSeen, ok := unseenSince(r.URL.RawQuery)
		if !ok {
			httpx.Problem(w, "bad_request")
			return
		}
		_, err = h.db.RevokeUnseenMachine(ctx, id, lastSeen, func() bool { return h.Online(id) }, h.now(), ev)
	}
	if errors.Is(err, store.ErrMachineSeen) {
		httpx.Problem(w, "conflict")
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	h.MachineChanged(ctx, id)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Hub) renameMachine(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "machine.rename.request")
	if !ok {
		return
	}
	alias := v.(*wire.MachineRenameRequest).Alias
	if !protocol.PlainLabel(alias) {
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
