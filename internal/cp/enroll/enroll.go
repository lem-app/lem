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

// Package enroll is ADR-0002 §6's device-code enrollment over HTTP.
//
// Agent endpoints (no cookie, so no Origin check):
//
//	POST /v1/enrollments           start: device key fixed here
//	POST /v1/enrollments/exchange  poll: pending, slow_down, or the approver
//	POST /v1/enrollments/confirm   the agent's signed decision; creates the machine
//
// Browser endpoints (session cookie, exact Origin; approval also step-up):
//
//	POST /v1/enrollments/lookup    what the approval page shows for a user_code
//	POST /v1/enrollments/approve   approve into a tenant, optionally replacing a machine
//
// Every signed layout and encoding comes from internal/protocol.
package enroll

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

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
)

// ADR-0002 §6 numbers, and this implementation's where the ADR names none
// (the global limits).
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
	UserCodeAlphabet    = "BCDFGHJKLMNPQRSTVWXZ" // RFC 8628 §6.1
	UserCodeLength      = 8
	// ApproveWarning is the text the approval page must show (§6).
	ApproveWarning = "Type a code only if `lem-agent enroll` is showing it on a machine in front of you. Never type a code someone sent you."
)

// Handlers serves the enrollment endpoints.
type Handlers struct {
	cfg    *config.Config
	db     *store.DB
	authz  authz.Authorizer
	auth   *auth.Service
	signer signing.Service
	now    func() time.Time
	limits Limits
	sleep  func(context.Context, time.Duration)

	startsPerNet     *ratelimit.Window
	startsPerWideNet *ratelimit.Window
	startsGlobal     *flood
	codeFailUser     *ratelimit.Window
	codeFailTotal    *flood
}

// New returns the handlers.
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
		cfg: cfg, db: db, authz: az, auth: a, signer: signer, now: now, limits: l, sleep: sleep,
		startsPerNet:     ratelimit.New(l.StartsPerNet, time.Hour),
		startsPerWideNet: ratelimit.New(l.StartsPerWideNet, time.Hour),
		startsGlobal:     newFlood(l.StartsGlobal, time.Hour, audit.EnrollmentStartFlood),
		codeFailUser:     ratelimit.New(l.CodeFailuresPerUser, CodeFailureWindow),
		codeFailTotal:    newFlood(l.CodeFailuresGlobal, CodeFailureWindow, audit.EnrollmentCodeFlood),
	}
}

var hintRE = regexp.MustCompile(`^[\x20-\x7e]{0,64}$`)

// ---- start -----------------------------------------------------------------

// StartRequest is POST /v1/enrollments.
type StartRequest struct {
	DevicePub string `json:"device_pub"`
	Hints     struct {
		Hostname string `json:"hostname"`
		Platform string `json:"platform"`
	} `json:"hints"`
}

// StartResponse answers it. There is no verification_uri_complete (§6).
type StartResponse struct {
	EnrollmentID    string `json:"enrollment_id"`
	DeviceCode      string `json:"device_code"`
	UserCode        string `json:"user_code"`
	VerificationURI string `json:"verification_uri"`
	EnrollChallenge string `json:"enroll_challenge"`
	ExpiresIn       int    `json:"expires_in"`
	Interval        int    `json:"interval"`
}

// Start handles POST /v1/enrollments: unauthenticated, rate limited.
func (h *Handlers) Start(w http.ResponseWriter, r *http.Request) {
	now := h.now()
	ip, netKey := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	// Every attempt counts against its own source, valid or not, so the
	// limit also bounds probing. Only these per-source limits refuse.
	if !h.startsPerNet.Allow(netKey, now) {
		httpx.Fail(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	if wide := httpx.Network(ip, 32, 48); strings.Contains(wide, ":") && !h.startsPerWideNet.Allow(wide, now) {
		httpx.Fail(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	var req StartRequest
	if !httpx.Decode(w, r, &req) {
		return
	}
	pub, err := protocol.DecodeBase64URL(req.DevicePub)
	if err != nil || len(pub) != ed25519.PublicKeySize || protocol.ValidatePublicKey(pub) != nil {
		httpx.Fail(w, http.StatusBadRequest, "invalid_device_pub")
		return
	}
	if !hintRE.MatchString(req.Hints.Hostname) || !hintRE.MatchString(req.Hints.Platform) {
		httpx.Fail(w, http.StatusBadRequest, "invalid_request")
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
	id := token.NewID("e", now)
	for attempt := 0; ; attempt++ {
		userCode := newUserCode()
		err = h.db.CreateEnrollment(r.Context(), store.Enrollment{
			ID:              id,
			DeviceCodeHash:  token.HashString(deviceCode),
			UserCodeHash:    token.HashString(userCode),
			DevicePub:       pub,
			EnrollChallenge: challenge,
			HintHostname:    req.Hints.Hostname,
			HintPlatform:    req.Hints.Platform,
			StartIP:         ip,
			StartNet:        netKey,
			PollInterval:    PollInterval,
			CreatedAt:       now,
			ExpiresAt:       now.Add(Lifetime),
		}, h.limits.MaxPendingPerNet, audit.Event{Type: audit.EnrollmentStarted, Enrollment: id, ClientIP: ip})
		switch {
		case err == nil:
			httpx.JSON(w, http.StatusCreated, StartResponse{
				EnrollmentID:    id,
				DeviceCode:      deviceCode,
				UserCode:        userCode[:4] + "-" + userCode[4:],
				VerificationURI: h.cfg.PublicOrigin + "/enroll",
				EnrollChallenge: protocol.EncodeBase64URL(challenge),
				ExpiresIn:       int(Lifetime / time.Second),
				Interval:        int(PollInterval / time.Second),
			})
			return
		case errors.Is(err, store.ErrCodeTaken) && attempt < 5:
			continue
		case errors.Is(err, store.ErrKeyKnown):
			httpx.Fail(w, http.StatusConflict, "device_key_known")
		case errors.Is(err, store.ErrTooManyPending):
			httpx.Fail(w, http.StatusTooManyRequests, "too_many_pending")
		default:
			httpx.Internal(w, r, err)
		}
		return
	}
}

// newUserCode draws UserCodeLength characters uniformly from the alphabet
// by rejection sampling: 20^8 ≈ 2^34.6 codes.
func newUserCode() string {
	out := make([]byte, 0, UserCodeLength)
	limit := byte(256 - 256%len(UserCodeAlphabet))
	for len(out) < UserCodeLength {
		for _, b := range token.Random(16) {
			if b < limit && len(out) < UserCodeLength {
				out = append(out, UserCodeAlphabet[int(b)%len(UserCodeAlphabet)])
			}
		}
	}
	return string(out)
}

// NormalizeUserCode upper-cases the input and drops dashes and spaces
// (§6). It returns false for anything that is then not a code.
func NormalizeUserCode(s string) (string, bool) {
	s = strings.ToUpper(strings.NewReplacer("-", "", " ", "").Replace(s))
	if len(s) != UserCodeLength {
		return "", false
	}
	for i := 0; i < len(s); i++ {
		if strings.IndexByte(UserCodeAlphabet, s[i]) < 0 {
			return "", false
		}
	}
	return s, true
}

// ---- exchange --------------------------------------------------------------

// ExchangeRequest is POST /v1/enrollments/exchange.
type ExchangeRequest struct {
	DeviceCode string `json:"device_code"`
}

// Approver is what the agent displays before asking for confirmation.
type Approver struct {
	UserID        string `json:"user_id"`
	Name          string `json:"name"`
	Email         string `json:"email"`
	EmailVerified bool   `json:"email_verified"`
	Issuer        string `json:"issuer"`
}

// ExchangeResponse is the approved answer.
type ExchangeResponse struct {
	Status       string    `json:"status"` // "approved"
	EnrollmentID string    `json:"enrollment_id"`
	CPOrigin     string    `json:"cp_origin"`
	Approver     Approver  `json:"approver"`
	Tenant       TenantRef `json:"tenant"`
	Alias        string    `json:"alias"`
	Replaces     *Replaced `json:"replaces,omitempty"`
}

// TenantRef names the tenant the machine would join.
type TenantRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Replaced names the machine a re-enrollment replaces (§11).
type Replaced struct {
	MachineID string `json:"machine_id"`
	Alias     string `json:"alias"`
}

// Exchange handles POST /v1/enrollments/exchange. Only the holder of the
// device code learns who approved (§6).
func (h *Handlers) Exchange(w http.ResponseWriter, r *http.Request) {
	var req ExchangeRequest
	if !httpx.Decode(w, r, &req) {
		return
	}
	ctx, now := r.Context(), h.now()
	e, ok := h.byDeviceCode(w, r, req.DeviceCode)
	if !ok {
		return
	}
	switch {
	case e.Status == store.EnrollDenied:
		httpx.Fail(w, http.StatusBadRequest, "access_denied")
		return
	case e.Status == store.EnrollConfirmed || e.ConsumedAt != nil:
		httpx.Fail(w, http.StatusBadRequest, "invalid_grant")
		return
	case !now.Before(e.ExpiresAt):
		httpx.Fail(w, http.StatusBadRequest, "expired_token")
		return
	}
	// RFC 8628 §3.5: polling faster than the interval adds 5 s to it.
	interval := e.PollInterval
	if e.LastPollAt != nil && now.Sub(*e.LastPollAt) < interval {
		interval += SlowDownStep
		if err := h.db.RecordPoll(ctx, e.ID, now, interval); err != nil {
			httpx.Internal(w, r, err)
			return
		}
		httpx.JSON(w, http.StatusBadRequest, httpx.Error{Error: "slow_down", Interval: int(interval / time.Second)})
		return
	}
	if err := h.db.RecordPoll(ctx, e.ID, now, interval); err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if e.Status == store.EnrollPending {
		httpx.Fail(w, http.StatusBadRequest, "authorization_pending")
		return
	}
	resp, err := h.approvedView(r, e)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.JSON(w, http.StatusOK, resp)
}

func (h *Handlers) byDeviceCode(w http.ResponseWriter, r *http.Request, code string) (store.Enrollment, bool) {
	if len(code) == 0 || len(code) > 64 {
		httpx.Fail(w, http.StatusBadRequest, "invalid_grant")
		return store.Enrollment{}, false
	}
	e, err := h.db.EnrollmentByDeviceCode(r.Context(), token.HashString(code))
	if errors.Is(err, store.ErrNotFound) {
		httpx.Fail(w, http.StatusBadRequest, "invalid_grant")
		return store.Enrollment{}, false
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return store.Enrollment{}, false
	}
	return e, true
}

func (h *Handlers) approvedView(r *http.Request, e store.Enrollment) (ExchangeResponse, error) {
	ctx := r.Context()
	u, err := h.db.UserByID(ctx, e.ApproverUserID)
	if err != nil {
		return ExchangeResponse{}, err
	}
	t, err := h.db.TenantByID(ctx, e.TenantID)
	if err != nil {
		return ExchangeResponse{}, err
	}
	// email_verified is reported true only for an issuer the operator
	// marked authoritative for email (§6); otherwise it never matches
	// --expect-account.
	verified := false
	for _, iss := range h.cfg.Issuers {
		if iss.URL == u.Issuer && iss.EmailVerifiedTrusted {
			verified = u.EmailVerified
		}
	}
	resp := ExchangeResponse{
		Status:       "approved",
		EnrollmentID: e.ID,
		CPOrigin:     h.cfg.PublicOrigin,
		Approver: Approver{
			UserID: u.ID, Name: u.DisplayName, Email: u.Email, EmailVerified: verified, Issuer: u.Issuer,
		},
		Tenant: TenantRef{ID: t.ID, Name: t.Name},
		Alias:  e.Alias,
	}
	if e.ReplacesMachineID != "" {
		m, err := h.db.MachineByID(ctx, e.ReplacesMachineID)
		if err != nil {
			return ExchangeResponse{}, err
		}
		resp.Replaces = &Replaced{MachineID: m.ID, Alias: m.Alias}
	}
	return resp, nil
}

// ---- confirm ---------------------------------------------------------------

// ConfirmRequest is POST /v1/enrollments/confirm. The CP rebuilds M_confirm
// from its own rows; the request names nothing the signature covers.
type ConfirmRequest struct {
	DeviceCode string `json:"device_code"`
	Decision   string `json:"decision"`
	Signature  string `json:"signature"`
}

// ConfirmResponse answers an accepted confirm: everything enrollment.json
// needs (ADR-0002 §3).
type ConfirmResponse struct {
	MachineID       string            `json:"machine_id"`
	KeyVersion      uint32            `json:"key_version"`
	CPOrigin        string            `json:"cp_origin"`
	Owner           Owner             `json:"owner"`
	ContinuityToken string            `json:"continuity_token"`
	PermitAnchors   map[string]string `json:"permit_anchors"` // kid → base64url public key
}

// Owner is ADR-0004's Verifier.Owner(): {cp_origin, user_id, tenant_id}.
type Owner struct {
	Issuer  string `json:"issuer"`
	Subject string `json:"subject"`
	Tenant  string `json:"tenant"`
}

// Confirm handles POST /v1/enrollments/confirm, the only step that creates
// a machine (§6).
func (h *Handlers) Confirm(w http.ResponseWriter, r *http.Request) {
	var req ConfirmRequest
	if !httpx.Decode(w, r, &req) {
		return
	}
	ctx, now := r.Context(), h.now()
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	e, ok := h.byDeviceCode(w, r, req.DeviceCode)
	if !ok {
		return
	}
	switch {
	case e.Status == store.EnrollDenied:
		httpx.Fail(w, http.StatusBadRequest, "access_denied")
		return
	case e.Status != store.EnrollApproved || e.ConsumedAt != nil:
		httpx.Fail(w, http.StatusBadRequest, "invalid_grant")
		return
	case !now.Before(e.ExpiresAt):
		httpx.Fail(w, http.StatusBadRequest, "expired_token")
		return
	}
	if req.Decision != protocol.DecisionAccept && req.Decision != protocol.DecisionReject {
		httpx.Fail(w, http.StatusBadRequest, "invalid_request")
		return
	}
	sig, err := protocol.DecodeBase64URL(req.Signature)
	if err != nil || len(sig) != ed25519.SignatureSize {
		httpx.Fail(w, http.StatusBadRequest, "invalid_request")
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
	// the CP recorded: another key, tenant or approver fails here (N-08).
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
		httpx.Fail(w, http.StatusBadRequest, "invalid_signature")
		return
	}
	if req.Decision == protocol.DecisionReject {
		// Marks it denied and notifies the approver: the audit record is
		// what the dashboard shows.
		err := h.db.DenyEnrollment(ctx, e.ID, now, audit.Event{
			Type: audit.EnrollmentDenied, Enrollment: e.ID, TenantID: e.TenantID,
			ActorID: e.ApproverUserID, ClientIP: ip, Reason: "agent_rejected",
		})
		switch {
		case errors.Is(err, store.ErrConflict):
			httpx.Fail(w, http.StatusBadRequest, "invalid_grant")
		case err != nil:
			httpx.Internal(w, r, err)
		default:
			httpx.JSON(w, http.StatusOK, map[string]string{"status": "denied"})
		}
		return
	}

	continuity := token.Random(32)
	events := []audit.Event{{
		Type: audit.MachineEnrolled, ActorID: e.ApproverUserID, TenantID: e.TenantID,
		Enrollment: e.ID, ClientIP: ip,
	}}
	if e.ReplacesMachineID != "" {
		// "authorised by NAME, not by the old key" (§11).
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
	case errors.Is(err, store.ErrConflict), errors.Is(err, store.ErrNotFound):
		httpx.Fail(w, http.StatusConflict, "conflict")
		return
	case err != nil:
		httpx.Internal(w, r, err)
		return
	}
	anchors := map[string]string{}
	for kid, pub := range h.signer.Anchors() {
		anchors[kid] = protocol.EncodeBase64URL(pub)
	}
	httpx.JSON(w, http.StatusOK, ConfirmResponse{
		MachineID:       m.ID,
		KeyVersion:      m.KeyVersion,
		CPOrigin:        h.cfg.PublicOrigin,
		Owner:           Owner{Issuer: h.cfg.PublicOrigin, Subject: m.OwnerUserID, Tenant: m.TenantID},
		ContinuityToken: protocol.EncodeBase64URL(continuity),
		PermitAnchors:   anchors,
	})
}

// ---- lookup and approve (browser) -------------------------------------------

// LookupRequest is POST /v1/enrollments/lookup.
type LookupRequest struct {
	UserCode string `json:"user_code"`
}

// LookupResponse is what the approval page shows (§6).
type LookupResponse struct {
	EnrollmentID   string    `json:"enrollment_id"`
	Hostname       string    `json:"hostname"`
	Platform       string    `json:"platform"`
	KeyFingerprint string    `json:"key_fingerprint"`
	StartNetwork   string    `json:"start_network"` // the IPv4 /24 or IPv6 /48, not the address
	ExpiresAt      time.Time `json:"expires_at"`
	Warning        string    `json:"warning"`
}

// ApproveRequest is POST /v1/enrollments/approve. ReplacesMachineID is
// read from this body only, never from the URL (§11).
type ApproveRequest struct {
	UserCode          string `json:"user_code"`
	TenantID          string `json:"tenant_id"`
	Alias             string `json:"alias"`
	ReplacesMachineID string `json:"replaces_machine_id"`
}

// lockedOut reports whether user_code lookups are locked for this user.
// Only the per-user count locks (review R1: a per-session count is reset
// by signing in again, and a global lock let one user close approval for
// everyone).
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

// findByCode looks a user_code up, counting failures. On false it has
// answered.
func (h *Handlers) findByCode(w http.ResponseWriter, r *http.Request, p auth.Principal, code string) (store.Enrollment, bool) {
	now := h.now()
	if h.lockedOut(p, now) {
		httpx.Fail(w, http.StatusTooManyRequests, "locked")
		return store.Enrollment{}, false
	}
	// Past the global wrong-code count, every lookup is slowed, correct
	// codes included; none is refused for it.
	if h.codeFailTotal.over(now) {
		h.sleep(r.Context(), h.limits.Slowdown)
	}
	norm, ok := NormalizeUserCode(code)
	if !ok {
		h.codeFailed(r, p, now)
		httpx.NotFound(w)
		return store.Enrollment{}, false
	}
	e, err := h.db.PendingEnrollmentByUserCode(r.Context(), token.HashString(norm), now)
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

// Lookup handles POST /v1/enrollments/lookup.
func (h *Handlers) Lookup(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	var req LookupRequest
	if !httpx.Decode(w, r, &req) {
		return
	}
	e, ok := h.findByCode(w, r, p, req.UserCode)
	if !ok {
		return
	}
	fp, err := protocol.HumanFingerprint(e.DevicePub)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.JSON(w, http.StatusOK, LookupResponse{
		EnrollmentID: e.ID, Hostname: e.HintHostname, Platform: e.HintPlatform,
		KeyFingerprint: fp, StartNetwork: httpx.Network(e.StartIP, 24, 48), ExpiresAt: e.ExpiresAt, Warning: ApproveWarning,
	})
}

// Approve handles POST /v1/enrollments/approve: a session, step-up and the
// Origin check (the router's) are required.
func (h *Handlers) Approve(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	var req ApproveRequest
	if !httpx.Decode(w, r, &req) {
		return
	}
	if !h.auth.StepUpFresh(p.Session) {
		httpx.JSON(w, http.StatusForbidden, httpx.Error{Error: "step_up_required", StepUp: auth.StepUpURL("/enroll")})
		return
	}
	e, ok := h.findByCode(w, r, p, req.UserCode)
	if !ok {
		return
	}
	ctx, now := r.Context(), h.now()
	target, err := h.authz.Authorize(ctx, p.User, authz.TenantEnroll, authz.Tenant(req.TenantID))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	alias := req.Alias
	if alias != "" && !validLabel(alias) {
		httpx.Fail(w, http.StatusBadRequest, "invalid_alias")
		return
	}
	if req.ReplacesMachineID != "" {
		mt, err := h.authz.Authorize(ctx, p.User, authz.MachineReplace, authz.Machine(req.ReplacesMachineID))
		if errors.Is(err, authz.ErrNotFound) || (err == nil && mt.Tenant.ID != target.Tenant.ID) {
			httpx.NotFound(w)
			return
		}
		if err != nil {
			httpx.Internal(w, r, err)
			return
		}
		// A replacement keeps the machine's alias (§11), so that is what
		// the agent is shown.
		alias = mt.Machine.Alias
	}
	if alias == "" && validLabel(e.HintHostname) {
		alias = e.HintHostname
	}
	if alias == "" {
		alias = "machine"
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
		httpx.Fail(w, http.StatusConflict, "conflict")
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.JSON(w, http.StatusOK, map[string]string{"status": "approved", "enrollment_id": e.ID})
}

// validLabel is ADR-0004 §3.1's label rule: 1-64 bytes of UTF-8 with no
// control characters (C0, C1, bidi) and no '#'.
func validLabel(s string) bool {
	if len(s) == 0 || len(s) > 64 || !utf8.ValidString(s) || strings.TrimSpace(s) == "" {
		return false
	}
	for _, r := range s {
		if r < 0x20 || (r >= 0x7f && r < 0xa0) || r == '#' || (r >= 0x202a && r <= 0x202e) ||
			(r >= 0x2066 && r <= 0x2069) || r == 0x200e || r == 0x200f || r == 0x061c {
			return false
		}
	}
	return !bytes.ContainsRune([]byte(s), 0xfeff)
}
