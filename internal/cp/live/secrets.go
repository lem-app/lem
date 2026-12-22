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
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The owner's browser asks the machine for its secret. The control plane relays a public key one
// way and a sealed answer the other: it cannot open the answer. The permit it mints binds the
// key the machine seals to, so the control plane decides which key that is.
func (h *Hub) createSecret(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.DecodeLimit(w, r, "secret.create.request", maxOperationBody)
	if !ok {
		return
	}
	req := v.(*wire.SecretCreateRequest)
	ctx, now := r.Context(), time.Now()
	epk, err := protocol.DecodeBase64URL(req.EPK)
	if err != nil || len(epk) != protocol.SecretKeyLen {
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
	if !h.opsFor(req.Lock).Allow(p.User.ID, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	a := h.engine(req.MachineID)
	if a == nil {
		httpx.Problem(w, "unavailable")
		return
	}
	if !a.sealed() {
		httpx.Problem(w, "engine_outdated")
		return
	}
	issued, err := h.signer.IssueOperation(ctx, p, t, signing.OperationRequest{
		Resource: req.MachineID, Action: protocol.ActMachineOperate, OpKey: req.Key, SecretKey: epk,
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
	o := &op{requestID: requestID, machineID: req.MachineID, key: req.Key, jti: issued.PermitID, sid: p.Session.SID, secret: true, readsLock: req.Lock != ""}
	h.addOp(o)
	if !h.sessionLive(ctx, p) {
		h.dropOp(o)
		httpx.Problem(w, "unauthenticated")
		return
	}
	if !a.p.send(&wire.SecretRequestMsg{Envelope: wire.Envelope{ID: requestID}, EPK: req.EPK, Permit: issued.Permit, Lock: a.lock(req.Lock)}) {
		h.dropOp(o)
		httpx.Problem(w, "unavailable")
		return
	}
	h.capOps(o)
	httpx.Reply(w, r, http.StatusAccepted, "secret.create.response", wire.SecretCreateResponse{Key: req.Key,
		HostKey: wire.HostKey{Pub: protocol.EncodeBase64URL(t.Machine.PublicKey), KeyVersion: t.Machine.KeyVersion}})
}

// Relayed as it came to the session that asked; a refusal only to the audit, but for what a machine
// with Lock on says the browser can do.
func (h *Hub) secretResult(ctx context.Context, a *engineSession, m *wire.SecretResult) {
	k := a.machineID + "/" + m.RequestID
	h.mu.Lock()
	o := h.ops[k]
	if o == nil || !o.secret {
		h.mu.Unlock()
		return
	}
	delete(h.ops, k)
	socks := h.socketsOf(o.sid)
	h.mu.Unlock()
	if m.Reason != "" {
		h.audit(ctx, audit.Event{Type: audit.PermitRejectedByHost, MachineID: a.machineID, SessionSID: o.sid, Reason: m.Reason})
		if m.Lock == "" || !o.readsLock {
			return
		}
	}
	out := &wire.BrowserSecretResult{Envelope: env(), MachineID: a.machineID, Key: o.key, Sealed: m.Sealed, Epoch: m.Epoch, Sig: m.Sig, Lock: m.Lock}
	for _, b := range socks {
		b.p.send(out)
	}
}

// The dashboard's sockets of one session. Called with h.mu held.
func (h *Hub) socketsOf(sid string) []*browserSession {
	var socks []*browserSession
	for b := range h.browsers {
		if b.tab == nil && b.p0.Session.SID == sid {
			socks = append(socks, b)
		}
	}
	return socks
}
