// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"net/http"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A machine that is uninstalled takes itself out of its account. Its key says which machine it is
// and nothing else in the request does, so it reaches no other one. Nobody's session has a say
// here: the owner's own way is revokeMachine.

const LeaveChallengeTTL = time.Minute

// The control plane keeps nothing when it issues one. One used twice does nothing the second
// time: the machine it names is gone for good.
func (h *Hub) leaveChallenge(machineID string, expires time.Time) [32]byte {
	var c [32]byte
	binary.BigEndian.PutUint64(c[:8], uint64(expires.UnixMilli()))
	m := hmac.New(sha256.New, h.leaveKey[:])
	m.Write(c[:8])
	m.Write([]byte(machineID))
	copy(c[8:], m.Sum(nil))
	return c
}

func (h *Hub) leaveChallengeGood(machineID string, c [32]byte, now time.Time) bool {
	expires := time.UnixMilli(int64(binary.BigEndian.Uint64(c[:8])))
	want := h.leaveChallenge(machineID, expires)
	return hmac.Equal(c[:], want[:]) && now.Before(expires)
}

func (h *Hub) leaveAllowed(w http.ResponseWriter, r *http.Request) (ip string, ok bool) {
	ip, netKey := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	now := time.Now()
	if !h.authsNet.Allow(netKey, now) || !h.authsWide.Allow(httpx.Network(ip, 24, 48), now) {
		httpx.Problem(w, "rate_limited")
		return ip, false
	}
	return ip, true
}

// Answers alike for a machine that does not exist.
func (h *Hub) startLeave(w http.ResponseWriter, r *http.Request) {
	if _, ok := h.leaveAllowed(w, r); !ok {
		return
	}
	if !httpx.EmptyBody(w, r, "machine.leave.challenge.request") {
		return
	}
	c := h.leaveChallenge(r.PathValue("machine_id"), h.now().Add(LeaveChallengeTTL))
	httpx.Reply(w, r, http.StatusOK, "machine.leave.challenge.response",
		wire.MachineLeaveChallengeResponse{Challenge: protocol.EncodeBase64URL(c[:])})
}

func (h *Hub) leaveMachine(w http.ResponseWriter, r *http.Request) {
	ip, ok := h.leaveAllowed(w, r)
	if !ok {
		return
	}
	v, ok := httpx.Decode(w, r, "machine.leave.request")
	if !ok {
		return
	}
	req := v.(*wire.MachineLeaveRequest)
	ctx, id := r.Context(), r.PathValue("machine_id")
	challenge, err1 := protocol.DecodeBase64URL(req.Challenge)
	sig, err2 := protocol.DecodeBase64URL(req.Sig)
	if err1 != nil || err2 != nil || !h.leaveChallengeGood(id, [32]byte(challenge), h.now()) {
		httpx.Problem(w, "access_denied")
		return
	}
	m, err := h.db.MachineByID(ctx, id)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		httpx.Internal(w, r, err)
		return
	}
	var msg []byte
	if err == nil {
		msg, err = protocol.MachineLeave{CPOrigin: h.cfg.PublicOrigin, MachineID: m.ID, KeyVersion: m.KeyVersion,
			Challenge: [32]byte(challenge)}.Encode()
	}
	if err != nil || !protocol.VerifyEd25519(m.PublicKey, msg, sig) {
		h.audit(ctx, audit.Event{Type: audit.MachineAuthFailed, MachineID: m.ID, ClientIP: ip, Reason: "leave_signature"})
		httpx.Problem(w, "access_denied")
		return
	}
	changed, err := h.db.RevokeMachine(ctx, m.ID, h.now(), audit.Event{Type: audit.MachineRevoked,
		TenantID: m.TenantID, ClientIP: ip, Reason: store.RemovedByMachine})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if changed {
		h.MachineChanged(ctx, m.ID)
	}
	w.WriteHeader(http.StatusNoContent)
}
