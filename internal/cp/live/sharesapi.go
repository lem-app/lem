// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/reports"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Everything the caller may not see is the uniform not_found.

func (h *Hub) mountSharing(r Router) {
	r.HandleCookie("POST /v1/shares", h.createShare)
	r.HandleCookie("GET /v1/shares", h.listShares)
	r.HandleCookie("POST /v1/shares/{share_id}/confirm", h.confirmShare)
	r.HandleCookie("POST /v1/shares/{share_id}/revoke", h.revokeShare)
	r.HandleCookie("POST /v1/shares/{share_id}/leave", h.leaveShare)
	r.HandleCookie("POST /v1/shares/{share_id}/dismiss", h.dismissNotice)
	r.HandleCookie("POST /v1/shares/{share_id}/repin", h.repin)
	r.HandleCookie("POST /v1/invitations/lookup", h.invitation(invitationLookup))
	r.HandleCookie("POST /v1/invitations/accept", h.invitation(invitationAccept))
	r.HandleCookie("POST /v1/invitations/decline", h.invitation(invitationDecline))
	r.HandleCookie("GET /v1/shared", h.listShared)
	r.HandleCookie("GET /v1/shared/{share_id}/presence", h.sharedPresence)
	r.HandleCookie("GET /v1/machines/{machine_id}/presence", h.machinePresence)
	r.HandleCookie("POST /v1/reports", h.createReport)
}

func (h *Hub) fresh(s store.Session) bool { return h.stepUpFresh != nil && h.stepUpFresh(s) }

func (h *Hub) limits(ctx context.Context, userID string) (entitlements.Entitlements, error) {
	if h.ents == nil {
		return entitlements.Unconfigured(entitlements.Unlimited), nil
	}
	return h.ents.For(ctx, userID)
}

const (
	LimitActiveShares              = store.LimitActiveShares
	LimitGuestConnections          = "guest_connections"
	LimitGuestConnectionsPerPerson = "guest_connections_per_person"
)

func over(limit, n int64) bool { return limit != entitlements.Unlimited && n >= limit }

func (h *Hub) trustedEmail(u store.User) string {
	return h.cfg.TrustedEmail(u.Issuer, u.Email, u.EmailVerified)
}

func (h *Hub) from(r *http.Request, p auth.Principal) store.From {
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	return store.From{ClientIP: ip, SessionSID: p.Session.SID}
}

type views struct {
	h        *Hub
	ctx      context.Context
	now      time.Time
	users    map[string]*store.User
	machines map[string]*store.Machine
	items    map[string]map[string]wire.InventoryItem
}

func (h *Hub) views(ctx context.Context) *views {
	return &views{h: h, ctx: ctx, now: h.now(), users: map[string]*store.User{}, machines: map[string]*store.Machine{},
		items: map[string]map[string]wire.InventoryItem{}}
}

func (v *views) user(id string) *store.User {
	if u, ok := v.users[id]; ok {
		return u
	}
	var out *store.User
	if u, err := v.h.db.UserByID(v.ctx, id); err == nil {
		out = &u
	}
	v.users[id] = out
	return out
}

func (v *views) machine(id string) *store.Machine {
	if m, ok := v.machines[id]; ok {
		return m
	}
	var out *store.Machine
	if m, err := v.h.db.MachineByID(v.ctx, id); err == nil {
		out = &m
	}
	v.machines[id] = out
	return out
}

func (v *views) item(machineID, resourceID string) (wire.InventoryItem, bool) {
	is, ok := v.items[machineID]
	if !ok {
		is = map[string]wire.InventoryItem{}
		if items, err := v.h.inventoryItems(v.ctx, machineID); err == nil {
			for _, it := range items {
				is[it.Ref.ID] = it
			}
		}
		v.items[machineID] = is
	}
	it, ok := is[resourceID]
	return it, ok
}

// The email is shown only if a provider trusted for email verified it; another provider's
// email_verified proves nothing.
func (v *views) person(id string) (name, email, provider string, since *int64) {
	u := v.user(id)
	if u == nil {
		return "Unnamed account", "", "Unknown provider", nil
	}
	name = wire.SanitizeText(u.Name(), 128)
	if name == "" {
		name = "Unnamed account"
	}
	if v.h.trustedEmail(*u) != "" {
		if e := wire.SanitizeText(u.Email, 254); e == u.Email && len(e) >= 3 {
			email = e
		}
	}
	provider = "Unknown provider"
	for _, iss := range v.h.cfg.Issuers {
		if iss.URL == u.Issuer {
			if n := wire.SanitizeText(iss.DisplayName, 64); n != "" {
				provider = n
			} else if n := wire.SanitizeText(iss.Slug, 64); n != "" {
				provider = n
			}
			break
		}
	}
	ms := u.CreatedAt.UnixMilli()
	return name, email, provider, &ms
}

func msPtr(t *time.Time) *int64 {
	if t == nil {
		return nil
	}
	ms := t.UnixMilli()
	return &ms
}

// The address an invitation is bound to is the owner's alone; once final neither side sees the
// other's email, and after PersonShownAfterEnd the owner sees only the grantee's ID.
func (v *views) view(s store.Share, owner bool) wire.ShareView {
	out := wire.ShareView{ID: s.ID, MachineID: s.MachineID, Resource: s.ResourceID, Role: string(s.Role),
		State: string(s.State), Lifetime: int64(s.Lifetime / time.Second), CreatedAt: s.CreatedAt.UnixMilli(),
		InviteExpiresAt: s.InviteExpiresAt.UnixMilli(), OwnerID: s.OwnerUserID, NotAfter: msPtr(s.NotAfter),
		EndedAt: msPtr(s.EndedAt), EndReason: s.EndReason}
	// The owner's own names stay the owner's: a guest is given the name the share was made with, and
	// no name for the machine, which is then "<owner>'s machine".
	out.ResourceLabel = s.SharedName
	if owner {
		if m := v.machine(s.MachineID); m != nil {
			out.MachineAlias = m.Alias
		}
	}
	it, listed := v.item(s.MachineID, s.ResourceID)
	if listed && it.Ref.Kind == s.ResourceKind {
		// The constant is no name: the owner is then told the share's own, if it still has one.
		if owner && it.Label != wire.ConstantLabel(it.Ref.Kind) {
			out.ResourceLabel = it.Label
		}
		// To the grantee only while the share is active, never once the app is gone from the inventory.
		if s.ResourceKind == store.KindApp && it.Upstream != nil && (owner || s.State == store.ShareActive) {
			out.Upstream = &wire.FrameUpstream{Port: it.Upstream.Port, Family: it.Upstream.Family}
		}
	}
	if s.State == store.ShareActive && s.ResourceKind == store.KindApp && s.Held == store.HeldListenerChanged {
		out.Held = wire.HeldListenerChanged
	}
	if owner && s.InviteEmail != "" {
		if e := wire.SanitizeText(s.InviteEmail, 254); e == s.InviteEmail && len(e) >= 3 {
			out.Email = e
		}
	}
	// An invitation made before the inviting session was kept promises nothing.
	out.Addressed = s.InviteEmail != "" && s.InviteSID != ""
	out.JoinedNotice = owner && s.State == store.ShareActive && s.OwnerNoticeAt != nil
	final := s.State.Final()
	var ownerEmail string
	out.OwnerName, ownerEmail, out.OwnerProvider, _ = v.person(s.OwnerUserID)
	if owner || !final {
		out.OwnerEmail = ownerEmail
	}
	if s.GranteeUserID != "" {
		out.GranteeID = s.GranteeUserID
		forgotten := owner && final && (s.EndedAt == nil || v.now.Sub(*s.EndedAt) >= store.PersonShownAfterEnd)
		if !forgotten {
			var granteeEmail string
			out.GranteeName, granteeEmail, out.GranteeProvider, out.GranteeSince = v.person(s.GranteeUserID)
			if !owner || !final {
				out.GranteeEmail = granteeEmail
			}
		}
	}
	return out
}

// An email invitation gives access on acceptance with no confirm, so making one (or a
// "Can type" share) needs a fresh re-authentication. The link token is in this response only.
func (h *Hub) createShare(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "share.create.request")
	if !ok {
		return
	}
	req := v.(*wire.ShareCreateRequest)
	ctx := r.Context()
	t, err := h.az.Authorize(ctx, p, authz.MachineShare, authz.Machine(req.MachineID))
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
	if !shareableKind(kind, req.Resource) || (kind == store.KindApp && !h.appSharing()) {
		httpx.NotFound(w)
		return
	}
	role := protocol.Role(req.Role)
	if !roleFits(kind, role) {
		httpx.Problem(w, "bad_request")
		return
	}
	if (role == protocol.RoleTerminalTypist || req.Email != "") && !h.fresh(p.Session) {
		httpx.Problem(w, "reauth_required")
		return
	}
	life := time.Duration(req.Lifetime) * time.Second
	if life == 0 {
		life = store.DefaultShareLifetime[role]
	}
	if max, ok := store.ShareMaxLifetime[role]; !ok || life > max {
		httpx.Problem(w, "bad_request")
		return
	}
	name := req.SharedName
	switch {
	case name == "":
		// A dashboard that sends none shares it under the name the machine last reported.
		if it, ok := h.views(ctx).item(req.MachineID, req.Resource); ok {
			name = it.Label
		}
	case strings.TrimSpace(name) == "":
		httpx.Problem(w, "bad_request")
		return
	}
	email, sid := "", ""
	if req.Email != "" {
		if email = store.NormalizeEmail(req.Email); email == "" {
			httpx.Problem(w, "bad_request")
			return
		}
		sid = p.Session.SID
	}
	e, err := h.limits(ctx, p.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	lim := store.InvitationLimits{PerDay: e.InvitationsPerDay, Pending: e.PendingInvitations,
		PeoplePerResource: e.PeoplePerResource}
	tok := token.Random(32)
	now := h.now()
	s, err := h.db.CreateInvitation(ctx, store.Share{ID: protocol.ShareIDPrefix + token.ULID(now), OwnerUserID: p.User.ID,
		TenantID: t.Tenant.ID, MachineID: req.MachineID, ResourceID: req.Resource, ResourceKind: kind, Role: role,
		Lifetime: life, InviteEmail: email, InviteSID: sid, CreatedAt: now,
		SharedName: name}, token.Hash(tok), lim, h.from(r, p))
	switch {
	case errors.Is(err, store.ErrLimitReached):
		// The owner's own limits: naming one tells them nothing of anyone else.
		var le *store.LimitError
		if errors.As(err, &le) {
			httpx.LimitReached(w, le.Limit)
		} else {
			httpx.Problem(w, "limit_reached")
		}
		return
	case errors.Is(err, store.ErrNotFound):
		httpx.NotFound(w)
		return
	case errors.Is(err, store.ErrBadShare):
		httpx.Problem(w, "bad_request")
		return
	case err != nil:
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusCreated, "share.create.response", wire.ShareCreateResponse{
		Share: h.views(ctx).view(s, true), Token: protocol.EncodeBase64URL(tok)})
}

func (h *Hub) listShares(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	ss, err := h.db.ListOwnerShares(r.Context(), p.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	// The Agent view marks the messages a guest may have sent only once one who may type has
	// connected: read from the control plane's own record of each connection it made.
	typed, err := h.db.TypistConnected(r.Context(), p.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	vs := h.views(r.Context())
	out := wire.ShareListResponse{Shares: make([]wire.ShareView, 0, len(ss))}
	for _, s := range ss {
		v := vs.view(s, true)
		if s.ResourceKind == store.KindTerminal {
			c := typed[s.ID]
			v.TypistConnected = &c
		}
		out.Shares = append(out.Shares, v)
	}
	httpx.Reply(w, r, http.StatusOK, "share.list.response", out)
}

func (h *Hub) ownShare(w http.ResponseWriter, r *http.Request, p auth.Principal) (store.Share, bool) {
	s, err := h.db.ShareByID(r.Context(), r.PathValue("share_id"))
	switch {
	case errors.Is(err, store.ErrNotFound) || (err == nil && s.OwnerUserID != p.User.ID):
		httpx.NotFound(w)
		return store.Share{}, false
	case err != nil:
		httpx.Internal(w, r, err)
		return store.Share{}, false
	}
	return s, true
}

// The share must have exactly the terms the owner's screen showed, and the grant is built from
// that same read, so what the engine grants is what the owner saw.
func (h *Hub) confirmShare(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "share.confirm.request")
	if !ok {
		return
	}
	req := v.(*wire.ShareConfirmRequest)
	s, ok := h.ownShare(w, r, p)
	if !ok {
		return
	}
	if s.ResourceKind == store.KindApp && !h.appSharing() {
		httpx.NotFound(w)
		return
	}
	if !h.fresh(p.Session) {
		httpx.Problem(w, "reauth_required")
		return
	}
	ctx := r.Context()
	if s.State != store.ShareAccepted || !h.now().Before(s.InviteExpiresAt) {
		httpx.Problem(w, "conflict")
		return
	}
	seen := store.ShareTerms{GranteeUserID: req.GranteeID, Role: protocol.Role(req.Role),
		Lifetime: time.Duration(req.Lifetime) * time.Second}
	if req.Lifetime <= 0 || req.Lifetime > int64(protocol.MaxShareLifetime/time.Second) || s.Terms() != seen {
		httpx.Problem(w, "conflict")
		return
	}
	act, err := h.activate(ctx, p, s, h.from(r, p), store.OnAccept{})
	var refused *grantRefused
	switch {
	case errors.Is(err, store.ErrLimitReached):
		// Counted again in the activation's transaction: another confirm may take the last place meanwhile.
		httpx.LimitReached(w, LimitActiveShares)
		return
	case errors.Is(err, errOffline), errors.Is(err, errGrantTimeout), errors.Is(err, errActivateUnsettled):
		httpx.Problem(w, "unavailable")
		return
	case errors.Is(err, errConfirmInFlight):
		httpx.Problem(w, "conflict")
		return
	case errors.Is(err, errEngineOutdated):
		httpx.Problem(w, "engine_outdated")
		return
	case errors.As(err, &refused):
		switch refused.code {
		case "unavailable", "busy", "interrupted", "state_unavailable":
			httpx.Problem(w, "unavailable")
		case grantLocked:
			httpx.Problem(w, "machine_locked")
		default:
			httpx.Problem(w, "conflict")
		}
		return
	case errors.Is(err, store.ErrConflict), errors.Is(err, store.ErrNotFound):
		httpx.Problem(w, "conflict")
		return
	case errors.Is(err, signing.ErrNotAllowed):
		httpx.NotFound(w)
		return
	case err != nil:
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "share.response", wire.ShareResponse{Share: h.views(ctx).view(act, true)})
}

// The one path to an active share.
func (h *Hub) activate(ctx context.Context, p auth.Principal, s store.Share, from store.From, on store.OnAccept) (store.Share, error) {
	grantee, err := h.db.UserByID(ctx, s.GranteeUserID)
	if err != nil || !grantee.Active() {
		return store.Share{}, store.ErrConflict
	}
	t, err := h.az.Authorize(ctx, p, authz.MachineOperate, authz.Machine(s.MachineID))
	if errors.Is(err, authz.ErrNotFound) {
		return store.Share{}, store.ErrConflict
	}
	if err != nil {
		return store.Share{}, err
	}
	e, err := h.limits(ctx, p.User.ID)
	if err != nil {
		return store.Share{}, err
	}
	n, err := h.db.CountActiveShares(ctx, p.User.ID)
	if err != nil {
		return store.Share{}, err
	}
	if over(e.ActiveShares, n) {
		return store.Share{}, &store.LimitError{Limit: LimitActiveShares}
	}
	act, err := h.grantShare(ctx, p, t, s, grantee, e.ActiveShares, from, on)
	if refused := (*grantRefused)(nil); errors.As(err, &refused) && refused.code == "not_found" {
		if ended, err := h.db.End(ctx, s.ID, store.EndResourceGone, h.now(), from); err == nil {
			h.sharesEnded(ctx, []store.Share{ended})
		}
	}
	return act, err
}

// No second confirm: only an account whose email a trusted provider verified as the address can
// accept. Only while the inviting session is live, and the owner decides when several users hold
// the address. The grantee's request ending does not stop it, so no engine grant goes unrecorded.
func (h *Hub) giveOnAccept(ctx context.Context, s store.Share) store.Share {
	if s.State != store.ShareAccepted || s.InviteEmail == "" || s.InviteSID == "" || h.sessionAs == nil {
		return s
	}
	if s.ResourceKind == store.KindApp && !h.appSharing() {
		return s
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), h.t.ShareGrant+activateTimeout)
	defer cancel()
	owner, err := h.sessionAs(ctx, s.InviteSID, s.OwnerUserID)
	if err != nil {
		if !errors.Is(err, auth.ErrUnauthenticated) {
			slog.Error("cp: an email invitation's acceptance: the owner's session", "share", s.ID, "err", err)
		}
		return s
	}
	on := store.OnAccept{Holds: func(u store.User) bool { return store.NormalizeEmail(h.trustedEmail(u)) == s.InviteEmail }}
	holders, err := h.db.EmailHolders(ctx, s.InviteEmail, on.Holds)
	if err != nil || len(holders) != 1 || holders[0] != s.GranteeUserID {
		if err != nil {
			slog.Error("cp: an email invitation's acceptance: the address's holders", "share", s.ID, "err", err)
		}
		return s
	}
	act, err := h.activate(ctx, owner, s, store.From{SessionSID: s.InviteSID}, on)
	if err == nil {
		return act
	}
	slog.Info("cp: an email invitation's acceptance did not give access: the owner confirms", "share", s.ID, "err", err)
	if now, err := h.db.ShareByID(ctx, s.ID); err == nil {
		return now
	}
	return s
}

func (h *Hub) dismissNotice(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !httpx.EmptyBody(w, r, "share.dismiss.request") {
		return
	}
	switch err := h.db.DismissShareNotice(r.Context(), r.PathValue("share_id"), p.User.ID); {
	case errors.Is(err, store.ErrNotFound):
		httpx.NotFound(w)
	case err != nil:
		httpx.Internal(w, r, err)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// It widens access, so it is the owner's alone and always needs a fresh re-authentication.
func (h *Hub) repin(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !httpx.EmptyBody(w, r, "share.repin.request") {
		return
	}
	s, ok := h.ownShare(w, r, p)
	if !ok {
		return
	}
	if s.ResourceKind == store.KindApp && !h.appSharing() {
		httpx.NotFound(w)
		return
	}
	if !h.fresh(p.Session) {
		httpx.Problem(w, "reauth_required")
		return
	}
	if s.ResourceKind != store.KindApp || s.State != store.ShareActive || s.Held == "" {
		httpx.Problem(w, "conflict")
		return
	}
	ctx := r.Context()
	t, err := h.az.Authorize(ctx, p, authz.MachineOperate, authz.Machine(s.MachineID))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.Problem(w, "conflict")
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	out, err := h.repinShare(ctx, p, t, s, h.from(r, p))
	var refused *grantRefused
	switch {
	case errors.Is(err, errOffline), errors.Is(err, errGrantTimeout):
		httpx.Problem(w, "unavailable")
		return
	case errors.Is(err, errEngineOutdated):
		httpx.Problem(w, "engine_outdated")
		return
	case errors.Is(err, errConfirmInFlight), errors.Is(err, errNotHeld), errors.Is(err, store.ErrConflict),
		errors.Is(err, store.ErrNotFound):
		httpx.Problem(w, "conflict")
		return
	case errors.As(err, &refused):
		switch refused.code {
		case "unavailable", "busy", "interrupted", "state_unavailable":
			httpx.Problem(w, "unavailable")
		case grantLocked:
			httpx.Problem(w, "machine_locked")
		default:
			httpx.Problem(w, "conflict")
		}
		return
	case errors.Is(err, signing.ErrNotAllowed):
		httpx.NotFound(w)
		return
	case err != nil:
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "share.response", wire.ShareResponse{Share: h.views(ctx).view(out, true)})
}

func (h *Hub) revokeShare(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !httpx.EmptyBody(w, r, "share.revoke.request") {
		return
	}
	s, ok := h.ownShare(w, r, p)
	if !ok {
		return
	}
	if f := h.beforeEnd.Load(); f != nil {
		(*f)(s.ID)
	}
	// Decided by the state when the store ends it, not as read above: a confirm may have activated it since.
	ctx := r.Context()
	out, err := h.db.StopSharing(ctx, s.ID, p.User.ID, h.now(), h.from(r, p))
	switch {
	case errors.Is(err, store.ErrNotFound):
		httpx.NotFound(w)
		return
	case errors.Is(err, store.ErrConflict):
	case err != nil:
		httpx.Internal(w, r, err)
		return
	default:
		h.sharesEnded(ctx, []store.Share{out})
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Hub) leaveShare(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !httpx.EmptyBody(w, r, "share.leave.request") {
		return
	}
	ctx := r.Context()
	out, err := h.db.Leave(ctx, r.PathValue("share_id"), p.User.ID, h.now(), h.from(r, p))
	switch {
	case errors.Is(err, store.ErrNotFound):
		httpx.NotFound(w)
		return
	case errors.Is(err, store.ErrConflict):
	case err != nil:
		httpx.Internal(w, r, err)
		return
	default:
		h.sharesEnded(ctx, []store.Share{out})
	}
	w.WriteHeader(http.StatusNoContent)
}

type invitationKind int

const (
	invitationLookup invitationKind = iota
	invitationAccept
	invitationDecline
)

// Every refusal counts against InvitationFailures, past which every attempt is refused,
// the right link included.
func (h *Hub) invitation(kind invitationKind) func(http.ResponseWriter, *http.Request, auth.Principal) {
	return func(w http.ResponseWriter, r *http.Request, p auth.Principal) {
		v, ok := httpx.Decode(w, r, "invitation.request")
		if !ok {
			return
		}
		req := v.(*wire.InvitationRequest)
		if (req.Token == "") == (req.ShareID == "") {
			httpx.Problem(w, "bad_request")
			return
		}
		ctx, wall, now, user := r.Context(), time.Now(), h.now(), p.User.ID
		if h.inviteFails.Exceeded(user, wall) {
			httpx.Problem(w, "rate_limited")
			return
		}
		from := h.from(r, p)
		miss := func() {
			h.invitationRefused(ctx, user, wall, "not_found", from)
			httpx.NotFound(w)
		}
		email := h.trustedEmail(p.User)
		id, tokenHash := req.ShareID, []byte(nil)
		if req.Token != "" {
			raw, err := protocol.DecodeBase64URL(req.Token)
			if err != nil || len(raw) != 32 {
				httpx.Problem(w, "bad_request")
				return
			}
			tokenHash = token.Hash(raw)
			s, err := h.db.ShareByTokenHash(ctx, tokenHash, now)
			if errors.Is(err, store.ErrNotFound) {
				miss()
				return
			}
			if err != nil {
				httpx.Internal(w, r, err)
				return
			}
			id = s.ID
		}
		var s store.Share
		var err error
		switch kind {
		case invitationLookup:
			s, err = h.db.LookupInvitation(ctx, id, tokenHash, user, email, now)
		case invitationAccept:
			s, err = h.db.Accept(ctx, id, tokenHash, user, email, now, from)
		case invitationDecline:
			s, err = h.db.DeclineInvitation(ctx, id, tokenHash, user, email, now, from)
		}
		switch {
		case errors.Is(err, store.ErrNotFound), errors.Is(err, store.ErrConflict):
			miss()
			return
		case errors.Is(err, store.ErrInvitationMismatch):
			h.invitationRefused(ctx, user, wall, "invitation_mismatch", from)
			httpx.Problem(w, "invitation_mismatch")
			return
		case err != nil:
			httpx.Internal(w, r, err)
			return
		}
		if kind == invitationDecline {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if kind == invitationAccept {
			s = h.giveOnAccept(ctx, s)
		}
		httpx.Reply(w, r, http.StatusOK, "share.response", wire.ShareResponse{Share: h.views(ctx).view(s, false)})
	}
}

// Bounded so that the audit table cannot be flooded.
func (h *Hub) invitationRefused(ctx context.Context, user string, wall time.Time, code string, from store.From) {
	n := h.inviteFails.Add(user, wall)
	if n != 1 && n != InvitationFailures {
		return
	}
	h.audit(ctx, audit.Event{Type: audit.ShareInvitationRefused, ActorID: user, Reason: fmt.Sprintf("%s=%d", code, n),
		ClientIP: from.ClientIP, SessionSID: from.SessionSID})
}

func (h *Hub) listShared(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	ss, invitations, err := h.db.ListGranteeShares(r.Context(), p.User.ID, h.trustedEmail(p.User), h.now())
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	vs := h.views(r.Context())
	out := wire.SharedListResponse{Shares: make([]wire.ShareView, 0, len(ss)), InvitationsTotal: invitations}
	for _, s := range ss {
		out.Shares = append(out.Shares, vs.view(s, false))
	}
	httpx.Reply(w, r, http.StatusOK, "shared.list.response", out)
}

// The engine's word names no one: an attachment is named only for the owner or an active
// grantee, so a lying snapshot cannot put another user's name on the page.
func (h *Hub) presenceOf(ctx context.Context, machineID, ownerID, only string) (wire.PresenceResponse, error) {
	out := wire.PresenceResponse{AttachedBy: []wire.PresenceItem{}}
	a := h.engine(machineID)
	if a == nil || !a.sharing() {
		return out, nil
	}
	out.Online = true
	h.mu.Lock()
	att := append([]wire.Attachment{}, h.presence[machineID]...)
	h.mu.Unlock()
	active, err := h.db.ActiveSharesForMachine(ctx, machineID)
	if err != nil {
		return wire.PresenceResponse{}, err
	}
	now := h.now()
	granted := map[string]bool{}
	for _, s := range active {
		if s.NotAfter != nil && now.Before(*s.NotAfter) {
			granted[s.ResourceID+"/"+s.GranteeUserID] = true
		}
	}
	vs := h.views(ctx)
	for _, x := range att {
		if (only != "" && x.Resource != only) || !(terminalPresence(x) || (appPresence(x) && a.appSharing())) {
			continue
		}
		item := wire.PresenceItem{Resource: x.Resource, Mode: x.Mode}
		if x.Sub != "" && (x.Sub == ownerID || granted[x.Resource+"/"+x.Sub]) {
			item.UserID = x.Sub
			item.Name, _, _, _ = vs.person(x.Sub)
		}
		out.AttachedBy = append(out.AttachedBy, item)
	}
	return out, nil
}

var (
	terminalIDRE = regexp.MustCompile(`^trm_[0-7][0-9A-HJKMNP-TV-Z]{25}$`)
	appIDRE      = regexp.MustCompile(`^app_[0-7][0-9A-HJKMNP-TV-Z]{25}$`)
)

func terminalID(id string) bool { return terminalIDRE.MatchString(id) }

func appID(id string) bool { return appIDRE.MatchString(id) }

func shareableKind(kind, id string) bool {
	return (kind == store.KindTerminal && terminalID(id)) || (kind == store.KindApp && appID(id))
}

func roleFits(kind string, role protocol.Role) bool {
	switch kind {
	case store.KindTerminal:
		return role == protocol.RoleTerminalViewer || role == protocol.RoleTerminalTypist
	case store.KindApp:
		return role == protocol.RoleAppUser
	}
	return false
}

func appPresence(x wire.Attachment) bool { return appID(x.Resource) && x.Mode == wire.ModeUse }

func terminalPresence(x wire.Attachment) bool {
	return terminalID(x.Resource) && (x.Mode == "control" || x.Mode == "view")
}

func (h *Hub) machinePresence(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	id := r.PathValue("machine_id")
	t, err := h.az.Authorize(r.Context(), p, authz.MachineRead, authz.Machine(id))
	if err != nil || t.Machine == nil {
		if err == nil || errors.Is(err, authz.ErrNotFound) {
			httpx.NotFound(w)
		} else {
			httpx.Internal(w, r, err)
		}
		return
	}
	out, err := h.presenceOf(r.Context(), id, t.Machine.OwnerUserID, "")
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "presence.response", out)
}

func (h *Hub) sharedPresence(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	s, err := h.db.ShareByID(r.Context(), r.PathValue("share_id"))
	if errors.Is(err, store.ErrNotFound) || (err == nil && (s.GranteeUserID != p.User.ID || s.State != store.ShareActive ||
		s.NotAfter == nil || !h.now().Before(*s.NotAfter))) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	out, err := h.presenceOf(r.Context(), s.MachineID, s.OwnerUserID, s.ResourceID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "presence.response", out)
}

// A link is one more invitation attempt, so this route probes links no faster than lookup.
// The link is neither stored nor spent.
func (h *Hub) createReport(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.DecodeLimit(w, r, "report.create.request", 8192)
	if !ok {
		return
	}
	req := v.(*wire.ReportCreateRequest)
	if h.reports == nil {
		httpx.NotFound(w)
		return
	}
	ctx, wall := r.Context(), time.Now()
	var linkHash []byte
	if req.Token != "" {
		raw, err := protocol.DecodeBase64URL(req.Token)
		if err != nil || len(raw) != 32 {
			httpx.Problem(w, "bad_request")
			return
		}
		if h.inviteFails.Exceeded(p.User.ID, wall) {
			httpx.ProblemContact(w, "rate_limited", h.cfg.AbuseContact)
			return
		}
		linkHash = token.Hash(raw)
	}
	subject := ""
	if s, err := h.db.ShareByID(ctx, req.ShareID); err == nil {
		switch p.User.ID {
		case s.OwnerUserID:
			subject = s.GranteeUserID
		case s.GranteeUserID:
			subject = s.OwnerUserID
		default:
			if s.State == store.ShareInvited && (linkHash != nil || (s.InviteEmail != "" && h.trustedEmail(p.User) == s.InviteEmail)) {
				subject = s.OwnerUserID
			}
		}
	}
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	id, err := h.reports.Submit(ctx, reports.Submission{ReporterUserID: p.User.ID, Network: httpx.Network(ip, 24, 48),
		SubjectUserID: subject, SubjectGrantID: req.ShareID, Reason: req.Reason, Text: req.Text, LinkTokenHash: linkHash})
	if errors.Is(err, reports.ErrNoSuchGrant) && linkHash != nil {
		h.invitationRefused(ctx, p.User.ID, wall, "not_found", h.from(r, p))
	}
	switch {
	case errors.Is(err, store.ErrBadReport):
		httpx.Problem(w, "bad_request")
	case errors.Is(err, reports.ErrLimited):
		contact := ""
		if ref := (*reports.Refused)(nil); errors.As(err, &ref) {
			contact = ref.Contact
		}
		httpx.ProblemContact(w, "rate_limited", contact)
	case errors.Is(err, reports.ErrNoSuchGrant):
		httpx.NotFound(w)
	case err != nil:
		httpx.Internal(w, r, err)
	default:
		httpx.Reply(w, r, http.StatusCreated, "report.create.response", wire.ReportCreateResponse{ID: id})
	}
}

func (h *Hub) createGuestConnection(w http.ResponseWriter, r *http.Request, p auth.Principal, req *wire.ConnectionCreateRequest, tab *tabRef) {
	if !h.sharing() {
		httpx.NotFound(w)
		return
	}
	ctx, wall := r.Context(), time.Now()
	t, err := authz.Grantee{DB: h.db}.Authorize(ctx, p, req.ShareID, req.MachineID, req.Resource, h.now())
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	s := t.Share
	kind, err := h.resourceKind(ctx, req.MachineID, req.Resource)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	// A terminal's share never opens an app, nor the reverse.
	if kind != s.ResourceKind || !shareableKind(kind, req.Resource) || (kind == store.KindApp && !h.appSharing()) {
		httpx.NotFound(w)
		return
	}
	a := h.engine(req.MachineID)
	switch {
	case a == nil:
		httpx.Problem(w, "unavailable")
		return
	case !a.sharing():
		httpx.NotFound(w)
		return
	case kind == store.KindApp && !a.appSharing():
		// Engines at 2 and 3 would admit an app guest without the controls sharing an app needs.
		httpx.NotFound(w)
		return
	case !a.isReconciled():
		httpx.Problem(w, "unavailable")
		return
	}
	var action protocol.Action
	mode := ""
	switch s.Role {
	case protocol.RoleTerminalViewer:
		action, mode = protocol.ActTerminalView, "view"
	case protocol.RoleTerminalTypist:
		action, mode = protocol.ActTerminalAttach, "control"
		if age := h.now().Sub(p.Session.LastAuthAt); age < 0 || age > GuestTypeReauth {
			httpx.Problem(w, "reauth_required")
			return
		}
	case protocol.RoleAppUser:
		action = protocol.ActAppOpen
	default:
		httpx.NotFound(w)
		return
	}
	if !h.connectsUser.Allow(p.User.ID, wall) || !h.connectsMachine.Allow(req.MachineID, wall) ||
		!h.connectsResource.Allow(p.User.ID+"/"+req.Resource, wall) {
		httpx.Problem(w, "rate_limited")
		return
	}
	e, err := h.limits(ctx, s.OwnerUserID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	// The grantee's own limit first: the owner's terminal limit tells them only that it is in use.
	all, own := h.guestConnections(req.MachineID, req.Resource, p.User.ID, wall)
	if own >= GuestConnectionsPerPerson {
		httpx.LimitReached(w, LimitGuestConnectionsPerPerson)
		return
	}
	if over(e.GuestConnections, all) {
		httpx.LimitReached(w, LimitGuestConnections)
		return
	}
	// The guest's shared pool, so a shared app holding the credentials it is given spends only
	// that pool, never what the guest's own machines need.
	relayState, ok := h.relayFor(w, r, p.User.ID, turn.Shared, req.Transport)
	if !ok {
		return
	}
	fp, err := protocol.DecodeBase64URL(req.FPB)
	if err != nil || len(fp) != 32 {
		httpx.Problem(w, "bad_request")
		return
	}
	issued, err := h.signer.IssueGuestConnection(ctx, p, t, signing.ConnectionRequest{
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
	ice, note, ok := h.iceFor(w, r, p.User.ID, turn.Shared, req.MachineID, req.Transport, relayState)
	if !ok {
		return
	}
	if f := h.guestMinted.Load(); f != nil {
		(*f)()
	}
	c := &conn{cid: issued.CID, jti: issued.PermitID, machineID: req.MachineID, userID: p.User.ID,
		sid: p.Session.SID, permit: issued.Permit, transport: req.Transport, ice: ice, created: wall,
		shareID: s.ID, ownerID: s.OwnerUserID, resource: req.Resource, guestLimit: e.GuestConnections, engine: a,
		tabID: tab.tabID(), jkt: tab.key()}
	h.mu.Lock()
	h.conns[issued.CID] = c
	h.mu.Unlock()
	if !h.sessionLive(ctx, p) {
		h.forget(issued.CID)
		h.revokePermits(req.MachineID, []string{issued.PermitID})
		httpx.Problem(w, "unauthenticated")
		return
	}
	// Read again now that the connection is recorded: a revocation after the decision above
	// found no connection to close.
	if !h.guestStillAllowed(ctx, c, p.Session, h.now(), h.engine(c.machineID)) || !h.tabStillAllowed(ctx, c.tabID, c.jkt) {
		h.forget(issued.CID)
		h.revokePermits(req.MachineID, []string{issued.PermitID})
		httpx.NotFound(w)
		return
	}
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	connected := audit.Event{Type: audit.ShareConnected, ActorID: p.User.ID, TenantID: s.TenantID, MachineID: s.MachineID,
		GrantID: s.ID, GranteeID: p.User.ID, ResourceID: s.ResourceID, Reason: string(s.Role), SessionSID: p.Session.SID,
		ClientIP: ip}
	if s.Role == protocol.RoleTerminalTypist {
		// The owner's Agent view marks what a guest may have sent once this row exists: a guest
		// who may type does not connect unrecorded.
		if err := h.db.RecordAt(ctx, h.now(), connected); err != nil {
			h.forget(issued.CID)
			h.revokePermits(req.MachineID, []string{issued.PermitID})
			httpx.Internal(w, r, err)
			return
		}
	} else {
		h.audit(ctx, connected)
	}
	httpx.Reply(w, r, http.StatusCreated, "connection.create.response", wire.ConnectionCreateResponse{
		CID: issued.CID, Permit: issued.Permit, ICEServers: ice, Relay: note, Mode: mode,
		HostKey: wire.HostKey{Pub: protocol.EncodeBase64URL(t.Machine.PublicKey), KeyVersion: t.Machine.KeyVersion},
	})
}
