// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine is enrolled by the link ceremony: its first message comes with its enrollment's
// start, a browser of the account checks it and claims the enrollment, and the machine confirms
// the owner that browser's reply named. Both messages are authenticated with a secret the
// control plane never sees, so the owner the machine takes is the one the browser named, not
// one the control plane records here.
package enroll

import (
	"context"
	"crypto/ed25519"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/link"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	Lifetime            = link.TTL
	PollInterval        = time.Second
	StartsPerNetPerHour = 10
	StartsGlobalPerHour = 1000
	MaxPendingPerNet    = 3
	// Another machine of the account with the same name gets a number: "build-box 2", ...
	maxAliasNumber = 99
)

const (
	bodyStartReq    = "enrollment.start.request"
	bodyStartResp   = "enrollment.start.response"
	bodyReplyReq    = "enrollment.reply.request"
	bodyConfirmReq  = "enrollment.confirm.request"
	bodyConfirmResp = "enrollment.confirm.response"
	bodyReplyResp   = "link.reply.response"
)

type Handlers struct {
	cfg    *config.Config
	db     *store.DB
	authz  authz.Authorizer
	auth   *auth.Service
	signer signing.Service
	links  *link.Handlers
	now    func() time.Time
	limits Limits
	sleep  func(context.Context, time.Duration)

	onEnrolled func(context.Context, store.Machine)

	startsPerNet     *ratelimit.Window
	startsPerWideNet *ratelimit.Window
	startsGlobal     *flood
}

func New(cfg *config.Config, db *store.DB, az authz.Authorizer, a *auth.Service, signer signing.Service, links *link.Handlers, now func() time.Time, o Options) *Handlers {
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
	h := &Handlers{
		cfg: cfg, db: db, authz: az, auth: a, signer: signer, links: links, now: now, limits: l, sleep: sleep, onEnrolled: o.OnEnrolled,
		startsPerNet:     ratelimit.New(l.StartsPerNet, time.Hour),
		startsPerWideNet: ratelimit.New(l.StartsPerWideNet, time.Hour),
		startsGlobal:     newFlood(l.StartsGlobal, time.Hour, audit.EnrollmentStartFlood),
	}
	links.SetClaimer(h.claim)
	return h
}

// The machine id is fixed when the enrollment is claimed, before the machine confirms, so the
// browser can name it in its sealed reply: it is the enrollment's own.
func MachineIDOf(enrollmentID string) string {
	return "m_" + strings.TrimPrefix(enrollmentID, "enr_")
}

// The first message's keys for a machine not enrolled yet: its key, no id, key version 0.
func enrollingKeys(pub []byte) []byte {
	return append(append([]byte(nil), pub...), 0, 0, 0, 0, 0, 0)
}

// POST /v1/enrollments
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
	hello := wire.LinkHelloResponse{Kind: protocol.LinkKindMachine, Keys: protocol.EncodeBase64URL(enrollingKeys(pub)), MAC: req.MAC, Sealed: req.Sealed}
	expires, err := h.links.StartMachine(req.RID, req.Shown, hello, func(expires time.Time) (string, error) {
		// rid takes the user code's place: one enrollment per rid, ever.
		return id, h.db.CreateEnrollment(r.Context(), store.Enrollment{
			ID:                id,
			DeviceCodeHash:    token.HashString(deviceCode),
			UserCodeHash:      token.HashString(req.RID),
			DevicePub:         pub,
			EnrollChallenge:   challenge,
			HintOS:            req.Platform.OS,
			HintEngineVersion: req.Platform.EngineVersion,
			StartIP:           ip,
			StartNet:          netKey,
			PollInterval:      PollInterval,
			CreatedAt:         now,
			ExpiresAt:         expires,
		}, h.limits.MaxPendingPerNet, audit.Event{Type: audit.EnrollmentStarted, Enrollment: id, ClientIP: ip})
	})
	switch {
	case err == nil:
	case errors.Is(err, link.ErrNotFound):
		httpx.NotFound(w)
		return
	case errors.Is(err, link.ErrConflict), errors.Is(err, store.ErrCodeTaken), errors.Is(err, store.ErrKeyKnown):
		httpx.Problem(w, "conflict")
		return
	case errors.Is(err, store.ErrTooManyPending):
		httpx.Problem(w, "rate_limited")
		return
	default:
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusCreated, bodyStartResp, wire.EnrollmentStartResponse{
		EnrollmentID:    id,
		DeviceCode:      deviceCode,
		EnrollChallenge: protocol.EncodeBase64URL(challenge),
		ExpiresIn:       max(1, int(expires.Sub(now)/time.Second)),
		Interval:        int(PollInterval / time.Second),
	})
}

// POST /v1/enrollments/reply: the browser's reply, for the holder of the device code.
func (h *Handlers) Reply(w http.ResponseWriter, r *http.Request) {
	if !h.links.EngineAllowed(w, r) {
		return
	}
	v, ok := httpx.Decode(w, r, bodyReplyReq)
	if !ok {
		return
	}
	e, ok := h.byDeviceCode(w, r, v.(*wire.EnrollmentReplyRequest).DeviceCode)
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
	case !h.now().Before(e.ExpiresAt):
		httpx.NotFound(w)
		return
	}
	reply, err := h.links.MachineReply(e.ID)
	switch {
	case errors.Is(err, link.ErrNotFound):
		httpx.NotFound(w)
	case err != nil:
		httpx.Internal(w, r, err)
	case reply == nil:
		httpx.Problem(w, "authorization_pending")
	default:
		httpx.Reply(w, r, http.StatusOK, bodyReplyResp, reply)
	}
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

// Files the enrollment under the claiming user, named alias or alias with a number when the
// account has a machine of that name, and gives the machine id it will take.
func (h *Handlers) claim(r *http.Request, enrollment string, p auth.Principal, req *wire.LinkClaimRequest) (*wire.LinkClaimResponse, error) {
	ctx := r.Context()
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	target, err := h.authz.Authorize(ctx, p, authz.TenantEnroll, authz.Tenant(req.TenantID))
	if errors.Is(err, authz.ErrNotFound) {
		return nil, link.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	now := h.now()
	for n := 1; n <= maxAliasNumber; n++ {
		alias := req.Alias
		if n > 1 {
			suffix := " " + strconv.Itoa(n)
			alias = truncateRunes(req.Alias, 64-len(suffix)) + suffix
		}
		err = h.db.ApproveEnrollment(ctx, store.Approval{
			EnrollmentID: enrollment, TenantID: target.Tenant.ID, ApproverUserID: p.User.ID, Alias: alias, Now: now,
		}, audit.Event{
			Type: audit.EnrollmentApproved, ActorID: p.User.ID, TenantID: target.Tenant.ID, Enrollment: enrollment,
			SessionSID: p.Session.SID, ClientIP: ip,
		})
		switch {
		case errors.Is(err, store.ErrAliasTaken):
			continue
		case errors.Is(err, store.ErrConflict):
			return nil, link.ErrConflict
		case err != nil:
			return nil, err
		}
		return &wire.LinkClaimResponse{MachineID: MachineIDOf(enrollment), KeyVersion: 1, Alias: alias}, nil
	}
	return nil, link.ErrConflict
}

// At most n bytes, cut at a character boundary.
func truncateRunes(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

func utf8RuneStart(b byte) bool { return b&0xC0 != 0x80 }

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
	// Verified with the key bound at start, over the tenant and owner the CP recorded: a machine
	// whose browser named another account fails here.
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
	m, err := h.db.ConfirmEnrollment(ctx, store.Confirmation{
		EnrollmentID:   e.ID,
		NewMachineID:   MachineIDOf(e.ID),
		ContinuityHash: token.Hash(continuity),
		Now:            now,
	}, audit.Event{
		Type: audit.MachineEnrolled, ActorID: e.ApproverUserID, TenantID: e.TenantID,
		Enrollment: e.ID, ClientIP: ip,
	})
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
	if h.onEnrolled != nil {
		h.onEnrolled(ctx, m)
	}
	u, err := h.db.UserByID(ctx, m.OwnerUserID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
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
		Account:         accountOf(u),
	})
}

// The account as the terminal names it: its email, else its name.
func accountOf(u store.User) string {
	if s := wire.SanitizeText(u.Email, 254); len(s) >= 3 {
		return s
	}
	if s := wire.SanitizeText(u.Name(), 254); s != "" {
		return s
	}
	return u.ID
}
