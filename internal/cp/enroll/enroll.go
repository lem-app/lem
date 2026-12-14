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

package enroll

import (
	"context"
	"crypto/ed25519"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	Lifetime            = 600 * time.Second
	PollInterval        = 5 * time.Second
	SlowDownStep        = 5 * time.Second
	StartsPerNetPerHour = 10
	StartsGlobalPerHour = 1000
	MaxPendingPerNet    = 3
	CodeFailuresPerUser = 10
	CodeFailureWindow   = 10 * time.Minute
	CodeFailuresGlobal  = 1000
	UserCodeLength      = 8
)

const (
	bodyStartReq     = "enrollment.start.request"
	bodyStartResp    = "enrollment.start.response"
	bodyExchangeReq  = "enrollment.exchange.request"
	bodyExchangeResp = "enrollment.exchange.response"
	bodyConfirmReq   = "enrollment.confirm.request"
	bodyConfirmResp  = "enrollment.confirm.response"
	bodyLookupReq    = "enrollment.lookup.request"
	bodyLookupResp   = "enrollment.lookup.response"
	bodyApproveReq   = "enrollment.approve.request"
)

type Handlers struct {
	cfg    *config.Config
	db     *store.DB
	authz  authz.Authorizer
	auth   *auth.Service
	signer signing.Service
	now    func() time.Time
	limits Limits
	sleep  func(context.Context, time.Duration)
	onMach func(context.Context, string)

	startsPerNet     *ratelimit.Window
	startsPerWideNet *ratelimit.Window
	startsGlobal     *flood
	codeFailUser     *ratelimit.Window
	codeFailTotal    *flood
}

func New(cfg *config.Config, db *store.DB, az authz.Authorizer, a *auth.Service, signer signing.Service, now func() time.Time, o Options) *Handlers {
	if now == nil {
		now = time.Now
	}
	l := DefaultLimits
	if o.Limits != nil {
		l = *o.Limits
	}
	sleep := o.Sleep
	if sleep == nil {
		sleep = sleepCtx
	}
	return &Handlers{
		cfg: cfg, db: db, authz: az, auth: a, signer: signer, now: now, limits: l, sleep: sleep, onMach: o.OnMachineChanged,
		startsPerNet:     ratelimit.New(l.StartsPerNet, time.Hour),
		startsPerWideNet: ratelimit.New(l.StartsPerWideNet, time.Hour),
		startsGlobal:     newFlood(l.StartsGlobal, time.Hour, audit.EnrollmentStartFlood),
		codeFailUser:     ratelimit.New(l.CodeFailuresPerUser, CodeFailureWindow),
		codeFailTotal:    newFlood(l.CodeFailuresGlobal, CodeFailureWindow, audit.EnrollmentCodeFlood),
	}
}

func unixMS(t time.Time) int64 { return t.UnixMilli() }

func (h *Handlers) Start(w http.ResponseWriter, r *http.Request) {
	now := h.now()
	ip, netKey := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	// Every attempt counts against its own source, valid or not, so the
	// limit also bounds probing.
	if !h.startsPerNet.Allow(netKey, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	if wide := httpx.Network(ip, 32, 48); strings.Contains(wide, ":") && !h.startsPerWideNet.Allow(wide, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	v, ok := httpx.Decode(w, r, bodyStartReq)
	if !ok {
		return
	}
	req := v.(*wire.EnrollmentStartRequest)
	pub, err := protocol.DecodeBase64URL(req.DevicePub)
	if err != nil || len(pub) != ed25519.PublicKeySize || protocol.ValidatePublicKey(pub) != nil {
		httpx.Problem(w, "bad_request")
		return
	}
	// The global count takes well-formed starts only, and never refuses:
	// past it, alert once and slow every start down.
	if h.startsGlobal.over(now) {
		h.sleep(r.Context(), h.limits.Slowdown)
	}
	h.startsGlobal.add(r.Context(), h.db, now)

	deviceCode := token.Secret()
	challenge := token.Random(32)
	id := token.NewID("enr", now)
	for attempt := 0; ; attempt++ {
		userCode := newUserCode()
		err = h.db.CreateEnrollment(r.Context(), store.Enrollment{
			ID:                id,
			DeviceCodeHash:    token.HashString(deviceCode),
			UserCodeHash:      token.HashString(userCode),
			DevicePub:         pub,
			EnrollChallenge:   challenge,
			HintHostname:      req.Hints.Hostname,
			HintOS:            req.Hints.OS,
			HintEngineVersion: req.Hints.EngineVersion,
			StartIP:           ip,
			StartNet:          netKey,
			PollInterval:      PollInterval,
			CreatedAt:         now,
			ExpiresAt:         now.Add(Lifetime),
		}, h.limits.MaxPendingPerNet, audit.Event{Type: audit.EnrollmentStarted, Enrollment: id, ClientIP: ip})
		switch {
		case err == nil:
			// No verification_uri_complete: the code is never in a link.
			httpx.Reply(w, r, http.StatusCreated, bodyStartResp, wire.EnrollmentStartResponse{
				EnrollmentID:    id,
				DeviceCode:      deviceCode,
				UserCode:        userCode,
				VerificationURI: h.cfg.PublicOrigin + "/enroll",
				EnrollChallenge: protocol.EncodeBase64URL(challenge),
				ExpiresIn:       int(Lifetime / time.Second),
				Interval:        int(PollInterval / time.Second),
			})
			return
		case errors.Is(err, store.ErrCodeTaken) && attempt < 5:
			continue
		case errors.Is(err, store.ErrKeyKnown):
			httpx.Problem(w, "conflict")
		case errors.Is(err, store.ErrTooManyPending):
			httpx.Problem(w, "rate_limited")
		default:
			httpx.Internal(w, r, err)
		}
		return
	}
}

func newUserCode() string {
	alphabet := wire.UserCodeAlphabet
	out := make([]byte, 0, UserCodeLength)
	limit := byte(256 - 256%len(alphabet))
	for len(out) < UserCodeLength {
		for _, b := range token.Random(16) {
			if b < limit && len(out) < UserCodeLength {
				out = append(out, alphabet[int(b)%len(alphabet)])
			}
		}
	}
	return string(out)
}

// Only the holder of the device code learns who approved.
func (h *Handlers) Exchange(w http.ResponseWriter, r *http.Request) {
	v, ok := httpx.Decode(w, r, bodyExchangeReq)
	if !ok {
		return
	}
	ctx, now := r.Context(), h.now()
	e, ok := h.byDeviceCode(w, r, v.(*wire.EnrollmentExchangeRequest).DeviceCode)
	if !ok {
		return
	}
	switch {
	case e.Status == store.EnrollDenied:
		httpx.Problem(w, "access_denied")
		return
	case e.Status == store.EnrollConfirmed || e.ConsumedAt != nil:
		httpx.Problem(w, "bad_request")
		return
	case !now.Before(e.ExpiresAt):
		httpx.Problem(w, "expired_token")
		return
	}
	// RFC 8628: polling faster than the interval adds 5 s to it; the engine adds it itself.
	interval := e.PollInterval
	if e.LastPollAt != nil && now.Sub(*e.LastPollAt) < interval {
		if err := h.db.RecordPoll(ctx, e.ID, now, interval+SlowDownStep); err != nil {
			httpx.Internal(w, r, err)
			return
		}
		httpx.Problem(w, "slow_down")
		return
	}
	if err := h.db.RecordPoll(ctx, e.ID, now, interval); err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if e.Status == store.EnrollPending {
		httpx.Problem(w, "authorization_pending")
		return
	}
	resp, err := h.approvedView(r, e)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, bodyExchangeResp, resp)
}

func (h *Handlers) byDeviceCode(w http.ResponseWriter, r *http.Request, code string) (store.Enrollment, bool) {
	e, err := h.db.EnrollmentByDeviceCode(r.Context(), token.HashString(code))
	if errors.Is(err, store.ErrNotFound) {
		httpx.Problem(w, "bad_request")
		return store.Enrollment{}, false
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return store.Enrollment{}, false
	}
	return e, true
}

func (h *Handlers) approvedView(r *http.Request, e store.Enrollment) (wire.EnrollmentExchangeResponse, error) {
	ctx := r.Context()
	u, err := h.db.UserByID(ctx, e.ApproverUserID)
	if err != nil {
		return wire.EnrollmentExchangeResponse{}, err
	}
	t, err := h.db.TenantByID(ctx, e.TenantID)
	if err != nil {
		return wire.EnrollmentExchangeResponse{}, err
	}
	// email_verified is true only for an issuer the operator marked authoritative
	// for email; otherwise it never matches --expect-account.
	verified := false
	for _, iss := range h.cfg.Issuers {
		if iss.URL == u.Issuer && iss.EmailVerifiedTrusted {
			verified = u.EmailVerified
		}
	}
	// No email: the member is absent (never a placeholder) and the engine refuses
	// unattended enrollment.
	email := u.Email
	if len(email) < 3 {
		email, verified = "", false
	}
	name := u.Name()
	return wire.EnrollmentExchangeResponse{
		EnrollmentID:      e.ID,
		Approver:          wire.Approver{Name: name, Email: email, EmailVerified: verified, Issuer: u.Issuer},
		Tenant:            wire.Tenant{ID: t.ID, Name: t.Name},
		OwnerUserID:       u.ID,
		ReplacesMachineID: e.ReplacesMachineID,
	}, nil
}

// The CP rebuilds M_confirm from its own rows; the request names nothing the
// signature covers.
func (h *Handlers) Confirm(w http.ResponseWriter, r *http.Request) {
	v, ok := httpx.Decode(w, r, bodyConfirmReq)
	if !ok {
		return
	}
	req := v.(*wire.EnrollmentConfirmRequest)
	ctx, now := r.Context(), h.now()
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	e, ok := h.byDeviceCode(w, r, req.DeviceCode)
	if !ok {
		return
	}
	switch {
	case e.Status == store.EnrollDenied:
		httpx.Problem(w, "access_denied")
		return
	case e.Status != store.EnrollApproved || e.ConsumedAt != nil:
		httpx.Problem(w, "bad_request")
		return
	case !now.Before(e.ExpiresAt):
		httpx.Problem(w, "expired_token")
		return
	}
	sig, err := protocol.DecodeBase64URL(req.Sig)
	if err != nil || len(sig) != ed25519.SignatureSize {
		httpx.Problem(w, "bad_request")
		return
	}
	msg, err := protocol.EnrollConfirm{
		CPOrigin:        h.cfg.PublicOrigin,
		EnrollmentID:    e.ID,
		DevicePub:       [32]byte(e.DevicePub),
		EnrollChallenge: [32]byte(e.EnrollChallenge),
		Decision:        req.Decision,
		TenantID:        e.TenantID,
		OwnerUserID:     e.ApproverUserID,
	}.Encode()
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	// Verified with the key bound at start, over the tenant and approver
	// the CP recorded: another key, tenant or approver fails here.
	if !protocol.VerifyEd25519(e.DevicePub, msg, sig) {
		// Only the device-code holder gets here, and it cannot sign:
		// end the enrollment rather than let it try again.
		if err := h.db.DenyEnrollment(ctx, e.ID, now, audit.Event{
			Type: audit.EnrollmentBadConfirm, Enrollment: e.ID, TenantID: e.TenantID,
			ActorID: e.ApproverUserID, ClientIP: ip, Reason: "signature",
		}); err != nil && !errors.Is(err, store.ErrConflict) {
			httpx.Internal(w, r, err)
			return
		}
		httpx.Problem(w, "bad_request")
		return
	}
	if req.Decision == protocol.DecisionReject {
		err := h.db.DenyEnrollment(ctx, e.ID, now, audit.Event{
			Type: audit.EnrollmentDenied, Enrollment: e.ID, TenantID: e.TenantID,
			ActorID: e.ApproverUserID, ClientIP: ip, Reason: "engine_rejected",
		})
		switch {
		case errors.Is(err, store.ErrConflict):
			httpx.Problem(w, "bad_request")
		case err != nil:
			httpx.Internal(w, r, err)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
		return
	}

	continuity := token.Random(32)
	events := []audit.Event{{
		Type: audit.MachineEnrolled, ActorID: e.ApproverUserID, TenantID: e.TenantID,
		Enrollment: e.ID, ClientIP: ip,
	}}
	if e.ReplacesMachineID != "" {
		events = append(events, audit.Event{
			Type: audit.MachineKeyReplaced, ActorID: e.ApproverUserID, TenantID: e.TenantID,
			Enrollment: e.ID, ClientIP: ip, Reason: "re_enrollment",
		})
	}
	m, err := h.db.ConfirmEnrollment(ctx, store.Confirmation{
		EnrollmentID:   e.ID,
		NewMachineID:   token.NewID("m", now),
		ContinuityHash: token.Hash(continuity),
		Now:            now,
	}, events...)
	switch {
	case errors.Is(err, store.ErrApproverInactive):
		if err := h.db.Record(ctx, audit.Event{
			Type: audit.EnrollmentBadConfirm, Enrollment: e.ID, TenantID: e.TenantID,
			ActorID: e.ApproverUserID, ClientIP: ip, Reason: "approver_disabled",
		}); err != nil {
			slog.Error("cp: audit", "err", err)
		}
		httpx.Problem(w, "access_denied")
		return
	case errors.Is(err, store.ErrConflict), errors.Is(err, store.ErrNotFound):
		httpx.Problem(w, "conflict")
		return
	case err != nil:
		httpx.Internal(w, r, err)
		return
	}
	if e.ReplacesMachineID != "" && h.onMach != nil {
		h.onMach(context.WithoutCancel(ctx), m.ID)
	}
	var anchors []wire.Anchor
	for kid, pub := range h.signer.Anchors() {
		anchors = append(anchors, wire.Anchor{Kid: kid, Pub: protocol.EncodeBase64URL(pub)})
	}
	httpx.Reply(w, r, http.StatusOK, bodyConfirmResp, wire.EnrollmentConfirmResponse{
		MachineID:       m.ID,
		KeyVersion:      m.KeyVersion,
		Owner:           wire.Principal{Iss: h.cfg.PublicOrigin, Sub: m.OwnerUserID, Ten: m.TenantID},
		ContinuityToken: protocol.EncodeBase64URL(continuity),
		PermitAnchors:   anchors,
	})
}

// Only the per-user count locks: a per-session count resets on sign-in, and a
// global lock would let one user close approval for everyone.
func (h *Handlers) lockedOut(p auth.Principal, now time.Time) bool {
	return h.codeFailUser.Exceeded(p.User.ID, now)
}

func (h *Handlers) codeFailed(r *http.Request, p auth.Principal, now time.Time) {
	h.codeFailTotal.add(r.Context(), h.db, now)
	if h.codeFailUser.Add(p.User.ID, now) == h.limits.CodeFailuresPerUser {
		ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
		if err := h.db.Record(r.Context(), audit.Event{
			Type: audit.EnrollmentCodeLocked, ActorID: p.User.ID, SessionSID: p.Session.SID, ClientIP: ip,
		}); err != nil {
			slog.Error("cp: audit", "err", err)
		}
	}
}

func (h *Handlers) findByCode(w http.ResponseWriter, r *http.Request, p auth.Principal, code string) (store.Enrollment, bool) {
	now := h.now()
	if h.lockedOut(p, now) {
		httpx.Problem(w, "rate_limited")
		return store.Enrollment{}, false
	}
	// Past the global wrong-code count every lookup is slowed, correct codes included;
	// none is refused for it.
	if h.codeFailTotal.over(now) {
		h.sleep(r.Context(), h.limits.Slowdown)
	}
	e, err := h.db.PendingEnrollmentByUserCode(r.Context(), token.HashString(code), now)
	if errors.Is(err, store.ErrNotFound) {
		h.codeFailed(r, p, now)
		httpx.NotFound(w)
		return store.Enrollment{}, false
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return store.Enrollment{}, false
	}
	return e, true
}

func (h *Handlers) Lookup(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, bodyLookupReq)
	if !ok {
		return
	}
	e, ok := h.findByCode(w, r, p, v.(*wire.EnrollmentLookupRequest).UserCode)
	if !ok {
		return
	}
	fp, err := protocol.HumanFingerprint(e.DevicePub)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, bodyLookupResp, wire.EnrollmentLookupResponse{
		EnrollmentID:   e.ID,
		Hints:          wire.Hints{Hostname: e.HintHostname, OS: e.HintOS, EngineVersion: e.HintEngineVersion},
		KeyFingerprint: fp,
		StartNetwork:   httpx.Network(e.StartIP, 24, 48), // the network, never the address
		ExpiresAt:      unixMS(e.ExpiresAt),
	})
}

func (h *Handlers) Approve(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, bodyApproveReq)
	if !ok {
		return
	}
	req := v.(*wire.EnrollmentApproveRequest)
	if !h.auth.StepUpFresh(p.Session) {
		httpx.Problem(w, "reauth_required")
		return
	}
	e, ok := h.findByCode(w, r, p, req.UserCode)
	if !ok {
		return
	}
	// The human approves exactly what the lookup showed.
	if e.ID != req.EnrollmentID {
		httpx.NotFound(w)
		return
	}
	ctx, now := r.Context(), h.now()
	target, err := h.authz.Authorize(ctx, p, authz.TenantEnroll, authz.Tenant(req.TenantID))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	alias := req.Alias
	if req.ReplacesMachineID == "" && strings.TrimSpace(alias) == "" {
		httpx.Problem(w, "bad_request")
		return
	}
	if req.ReplacesMachineID != "" {
		mt, err := h.authz.Authorize(ctx, p, authz.MachineReplace, authz.Machine(req.ReplacesMachineID))
		if errors.Is(err, authz.ErrNotFound) || (err == nil && mt.Tenant.ID != target.Tenant.ID) {
			httpx.NotFound(w)
			return
		}
		if err != nil {
			httpx.Internal(w, r, err)
			return
		}
		alias = mt.Machine.Alias
	}
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	err = h.db.ApproveEnrollment(ctx, store.Approval{
		EnrollmentID: e.ID, TenantID: target.Tenant.ID, ApproverUserID: p.User.ID, Alias: alias,
		ReplacesMachineID: req.ReplacesMachineID, Now: now,
	}, audit.Event{
		Type: audit.EnrollmentApproved, ActorID: p.User.ID, TenantID: target.Tenant.ID, Enrollment: e.ID,
		MachineID: req.ReplacesMachineID, SessionSID: p.Session.SID, ClientIP: ip,
	})
	if errors.Is(err, store.ErrConflict) {
		httpx.Problem(w, "conflict")
		return
	}
	if errors.Is(err, store.ErrAliasTaken) {
		httpx.Problem(w, "alias_taken")
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
