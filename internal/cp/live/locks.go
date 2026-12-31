// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The most a lock.create.request can be: its request in base64url and what is around it.
const maxLockBody = 128 << 10

// The owner's browser asks a machine about its lock, or hands it Changes it missed. The control
// plane relays the bytes and keeps nothing of them or of the answer: a browser may hold a Change that no
// machine has taken, and what is kept of a lock comes from the machines (lockcopy.go). It is served
// where Lock is not offered too, for a lock made before.
func (h *Hub) createLock(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !h.cfg.LockRelay() {
		httpx.NotFound(w)
		return
	}
	v, ok := httpx.DecodeLimit(w, r, "lock.create.request", maxLockBody)
	if !ok {
		return
	}
	req := v.(*wire.LockCreateRequest)
	ctx, now := r.Context(), time.Now()
	raw, err := protocol.DecodeBase64URL(req.Request)
	if err == nil {
		_, err = protocol.ParseLockRequest(raw)
	}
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
	if !h.locksUser.Allow(p.User.ID, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	a := h.engine(req.MachineID)
	if a == nil {
		httpx.Problem(w, "unavailable")
		return
	}
	if a.proto < wire.VersionLock {
		httpx.Problem(w, "engine_outdated")
		return
	}
	issued, err := h.signer.IssueOperation(ctx, p, t, signing.OperationRequest{
		Resource: req.MachineID, Action: protocol.ActMachineOperate, OpKey: req.Key, Lock: raw,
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
	o := &op{requestID: requestID, machineID: req.MachineID, key: req.Key, jti: issued.PermitID, sid: p.Session.SID, lock: true}
	h.addOp(o)
	if !h.sessionLive(ctx, p) {
		h.dropOp(o)
		httpx.Problem(w, "unauthenticated")
		return
	}
	ask := &wire.LockRequestMsg{Envelope: wire.Envelope{ID: requestID}, Request: req.Request, Permit: issued.Permit,
		Names: req.Names && a.proto >= wire.VersionLockNames}
	if a.machines() {
		ask.Machines, ask.Roster = req.Machines, req.Roster
	}
	if !a.p.send(ask) {
		h.dropOp(o)
		httpx.Problem(w, "unavailable")
		return
	}
	h.capOps(o)
	httpx.Reply(w, r, http.StatusAccepted, "lock.create.response", wire.LockCreateResponse{Key: req.Key,
		HostKey: wire.HostKey{Pub: protocol.EncodeBase64URL(t.Machine.PublicKey), KeyVersion: t.Machine.KeyVersion}})
}

func (h *Hub) lockResult(ctx context.Context, a *engineSession, m *wire.LockResult) {
	k := a.machineID + "/" + m.RequestID
	h.mu.Lock()
	o := h.ops[k]
	if o == nil || !o.lock {
		h.mu.Unlock()
		return
	}
	delete(h.ops, k)
	socks := h.socketsOf(o.sid)
	h.mu.Unlock()
	if m.Reason != "" {
		h.audit(ctx, audit.Event{Type: audit.PermitRejectedByHost, MachineID: a.machineID, SessionSID: o.sid, Reason: m.Reason})
		return
	}
	out := &wire.BrowserLockResult{Envelope: env(), MachineID: a.machineID, Key: o.key, Sealed: m.Sealed, Sig: m.Sig}
	for _, b := range socks {
		b.p.send(out)
	}
}

// Which allowance an operation or a request for the secret comes out of. The control plane cannot see
// which are Lock's, but for lock: the machine turns Lock on, or lets a locked browser in, by nothing
// else. Anybody can send it, and gets no more than both allowances.
func (h *Hub) opsFor(shown string) *ratelimit.Window {
	if shown != "" {
		return h.locksUser
	}
	return h.opsUser
}

// What a machine with Lock on said the browser can do, for a browser that sent lock and so knows
// the member.
func (c *conn) lockCode(code string) string {
	if !c.readsLock {
		return ""
	}
	return code
}
