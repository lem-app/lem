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
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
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

// The sharing API (ADR-0010 §6.4, §8; docs/design/sharing-api.md), mounted
// only with sharing on. Every route is a cookie route (the Origin rule and
// the Lem-User binding apply), and everything the caller may not see is
// the uniform not_found. Names and emails go out as the control plane
// knows them, sanitised (N-07); the dashboard escapes them.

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

// fresh reports a session re-authenticated within the window (ADR-0007
// §3.3).
func (h *Hub) fresh(s store.Session) bool { return h.stepUpFresh != nil && h.stepUpFresh(s) }

// limits is the user's entitlements, unlimited without a lookup.
func (h *Hub) limits(ctx context.Context, userID string) (entitlements.Entitlements, error) {
	if h.ents == nil {
		return entitlements.Unconfigured(entitlements.Unlimited), nil
	}
	return h.ents.For(ctx, userID)
}

// The limits limit_reached names beyond the store's (problem limit): the
// entitlements' keys, and the per-person guest connection rule.
const (
	LimitActiveShares              = store.LimitActiveShares
	LimitGuestConnections          = "guest_connections"
	LimitGuestConnectionsPerPerson = "guest_connections_per_person"
)

// over reports whether n already uses up limit.
func over(limit, n int64) bool { return limit != entitlements.Unlimited && n >= limit }

// trustedEmail is the user's email as sharing compares it: only when an
// email-trusted issuer verified it (config.TrustedEmail).
func (h *Hub) trustedEmail(u store.User) string {
	return h.cfg.TrustedEmail(u.Issuer, u.Email, u.EmailVerified)
}

func (h *Hub) from(r *http.Request, p auth.Principal) store.From {
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	return store.From{ClientIP: ip, SessionSID: p.Session.SID}
}

// ---- views ---------------------------------------------------------------

// views builds share views for one response, reading each user, machine
// and inventory once.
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

// item is the resource as the machine's engine last reported it, and
// whether it did.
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

// person is a user's name, verified email (or "") and provider name, as
// the control plane knows them, sanitised for display (N-07). The email
// is shown only under the rule invitations are matched by: verified by a
// provider trusted for email (config.TrustedEmail); an email_verified
// claim from any other provider proves nothing, and is not shown.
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

// view is s as its owner (owner true) or its grantee or invitee sees it:
// the address an invitation is bound to is the owner's to see only. Once
// the share is final, neither side sees the other's email; and
// store.PersonShownAfterEnd after it ended, the owner sees only the
// grantee's ID (someone who merely declined a link included): what the
// grantee is now called is no longer the owner's to read.
func (v *views) view(s store.Share, owner bool) wire.ShareView {
	out := wire.ShareView{ID: s.ID, MachineID: s.MachineID, Resource: s.ResourceID, Role: string(s.Role),
		State: string(s.State), Lifetime: int64(s.Lifetime / time.Second), CreatedAt: s.CreatedAt.UnixMilli(),
		InviteExpiresAt: s.InviteExpiresAt.UnixMilli(), OwnerID: s.OwnerUserID, NotAfter: msPtr(s.NotAfter),
		EndedAt: msPtr(s.EndedAt), EndReason: s.EndReason}
	if m := v.machine(s.MachineID); m != nil {
		out.MachineAlias = m.Alias
	}
	it, listed := v.item(s.MachineID, s.ResourceID)
	if listed && it.Ref.Kind == s.ResourceKind {
		out.ResourceLabel = it.Label
		// An app share's port and family (ADR-0013 §10.2), for the guest's
		// frame init: to the owner, who knows them, and to the grantee only
		// while the share is active, when there is a frame to init; never
		// once the app is gone from the inventory.
		if s.ResourceKind == store.KindApp && it.Upstream != nil && (owner || s.State == store.ShareActive) {
			out.Upstream = &wire.FrameUpstream{Port: it.Upstream.Port, Family: it.Upstream.Family}
		}
	}
	// Held is an active app share's only, to both parties (ADR-0013 §5.2).
	if s.State == store.ShareActive && s.ResourceKind == store.KindApp && s.Held == store.HeldListenerChanged {
		out.Held = wire.HeldListenerChanged
	}
	if owner && s.InviteEmail != "" {
		if e := wire.SanitizeText(s.InviteEmail, 254); e == s.InviteEmail && len(e) >= 3 {
			out.Email = e
		}
	}
	// Only what giveOnAccept may do: an invitation made before the
	// inviting session was kept promises nothing, and once the share left
	// accepted the session is cleared (it was given, or it ended).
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

// ---- the owner's routes ----------------------------------------------------

// createShare is POST /v1/shares: the owner invites someone to one of the
// machine's terminals (ADR-0010 §8.1) or apps (ADR-0013, Can use, only
// where apps can be shared: else not_found). The machine must be the
// user's and active, and the resource one its engine reported (else
// not_found), with a role of its kind (else bad_request); creating an app
// share does not need the engine at sharing apps' version, giving it does;
// "Can type", and any invitation addressed to an email, needs a fresh
// re-authentication (reauth_required): an email invitation gives access
// when its invitee accepts it, with no confirm, so the owner signs in again
// here instead (ADR-0010 §18), and the invitation keeps the session it was
// made in. The owner's invitation limits are counted in the store's
// transaction (limit_reached). The link token is in this response only.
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
	// A resource the engine reported, of the kind its ID names; an app
	// only where apps can be shared (ADR-0013 §7.1): anything else is as
	// a resource that does not exist.
	if !shareableKind(kind, req.Resource) || (kind == store.KindApp && !h.appSharing()) {
		httpx.NotFound(w)
		return
	}
	role := protocol.Role(req.Role)
	if !roleFits(kind, role) {
		httpx.Problem(w, "bad_request") // the schema's variants already pair them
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
		Lifetime: life, InviteEmail: email, InviteSID: sid, CreatedAt: now}, token.Hash(tok), lim, h.from(r, p))
	switch {
	case errors.Is(err, store.ErrLimitReached):
		// The owner's own limits: naming one tells them nothing of anyone
		// else.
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

// listShares is GET /v1/shares: every share the user made.
func (h *Hub) listShares(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	ss, err := h.db.ListOwnerShares(r.Context(), p.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	vs := h.views(r.Context())
	out := wire.ShareListResponse{Shares: make([]wire.ShareView, 0, len(ss))}
	for _, s := range ss {
		out.Shares = append(out.Shares, vs.view(s, true))
	}
	httpx.Reply(w, r, http.StatusOK, "share.list.response", out)
}

// ownShare reads the share the path names if the user owns it; otherwise
// it has answered not_found.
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

// confirmShare is POST /v1/shares/{share_id}/confirm (ADR-0010 §5.2): the
// owner gives access to the account that accepted. The body is what the
// owner's screen showed (grantee, role, lifetime): the share read here
// must have exactly those terms, or the confirm is conflict before
// anything is minted, and the share.grant is built from that same read,
// so what the engine grants is what the owner saw (Activate checks the
// terms again in its own transaction). Always a fresh re-authentication;
// then activate: the owner's active-shares limit, share.grant to the
// machine's engine, and the share is active once the engine acknowledged
// it. Offline, or no result in time: unavailable (a retry is safe). A
// confirm of a share whose confirm is still in flight: conflict. An engine
// that does not speak sharing: engine_outdated.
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
		httpx.NotFound(w) // apps are not shared here (ADR-0013 §7.1)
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
		httpx.Problem(w, "conflict") // the share is not what the owner saw
		return
	}
	act, err := h.activate(ctx, p, s, h.from(r, p), store.OnAccept{})
	var refused *grantRefused
	switch {
	case errors.Is(err, store.ErrLimitReached):
		// Counted before the grant, and again in the activation's
		// transaction: another share confirmed meanwhile took the last
		// place (the grant is revoked).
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

// activate gives an accepted share access, as p, its owner (ADR-0010
// §5.2): the one path to an active share, which the owner's confirm and an
// email invitation's acceptance (giveOnAccept) both take. The grantee must
// be active and the machine still p's (else store.ErrConflict); the
// owner's active-shares limit is counted (ErrLimitReached; counted again
// in Activate's own transaction); then grantShare, with its one confirm
// per share at a time, its re-read under that mark, the engine's answer
// and the activation's checks (with on's, for a share given on its
// acceptance). An engine that has no such terminal ends the share
// (resource_gone): it can never be granted (§8.4).
func (h *Hub) activate(ctx context.Context, p auth.Principal, s store.Share, from store.From, on store.OnAccept) (store.Share, error) {
	grantee, err := h.db.UserByID(ctx, s.GranteeUserID)
	if err != nil || !grantee.Active() {
		return store.Share{}, store.ErrConflict
	}
	t, err := h.az.Authorize(ctx, p, authz.MachineOperate, authz.Machine(s.MachineID))
	if errors.Is(err, authz.ErrNotFound) {
		return store.Share{}, store.ErrConflict // the machine was removed: the sweep ends the share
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

// giveOnAccept gives access to an invitation addressed to an email as its
// invitee accepts it (ADR-0010 §18, the owner's decision of 2026-12-06):
// the owner named who may have access, and only an account whose email a
// provider trusted for email verified as that address could accept it
// (store.Accept), so there is no second confirm. It runs activate, the
// confirm's own path, as the owner, under the session the invitation was
// made in (the owner signed in again to make it), and only while that
// session is live: signed out, revoked or expired, the share waits as
// accepted and the owner confirms it, as for a link. When more than one
// active Lem user holds the address (two providers, or a former holder),
// "that address's account" is ambiguous, and the owner's confirm, which
// shows which account accepted, decides: checked here before anything is
// sent, and again in the activation's own transaction, so that an account
// that appears meanwhile is counted. So it does on any refusal or failure
// (the machine offline, an engine that does not answer or is too old, the
// owner's limit, a confirm already in flight), except an engine that has
// no such terminal, which ends the share (resource_gone) as for a
// confirm: nothing is retried, and the owner's confirm is the way on. A
// link invitation is never given here. It returns the share as it is
// then. The grantee's request ending does not stop it, as for a confirm,
// so that no engine grant is left that the control plane never recorded.
// A share given here carries the owner's notice of it until dismissed.
func (h *Hub) giveOnAccept(ctx context.Context, s store.Share) store.Share {
	if s.State != store.ShareAccepted || s.InviteEmail == "" || s.InviteSID == "" || h.sessionAs == nil {
		return s
	}
	if s.ResourceKind == store.KindApp && !h.appSharing() {
		return s // apps are not shared here (ADR-0013 §7.1): it waits for the owner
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

// dismissNotice is POST /v1/shares/{share_id}/dismiss: the owner has seen
// that the share was given on its acceptance (ADR-0010 §18), and the
// notice of it goes. A share that is not the user's, or has no notice, is
// the uniform not_found.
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

// repin is POST /v1/shares/{share_id}/repin (ADR-0013 §5.2): the owner's
// Continue sharing of an app share that is held, after which the guests
// may use whatever program serves the app's port now. It widens access,
// so it is the owner's alone (anyone else: not_found, as for a share that
// does not exist, and for an app share where apps are not shared) and
// always needs a fresh re-authentication (reauth_required), as a confirm.
// conflict unless the share is an active app share that is held, and while
// a confirm or repin of it is in flight; engine_outdated when the
// machine's engine session is below sharing apps' version; unavailable
// while the machine is offline or does not answer (a retry is safe: a
// repin pins what serves the port when it is applied). The body is empty;
// the share.grant is built from the share the control plane holds.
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
		httpx.Problem(w, "conflict") // nothing to continue
		return
	}
	ctx := r.Context()
	t, err := h.az.Authorize(ctx, p, authz.MachineOperate, authz.Machine(s.MachineID))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.Problem(w, "conflict") // the machine was removed: the sweep ends the share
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

// revokeShare is POST /v1/shares/{share_id}/revoke: the owner ends a
// share. An invitation is cancelled, an accepted one declined, an active
// one revoked (Stop sharing): its grant is revoked on the engine now, or
// before anything else when it reconnects, and the grantee's connections
// close. A share already ended answers as the first time (204).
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
	// Declined, revoked or cancelled by the state the share is in when the
	// store ends it, not as read above: a confirm may have activated it
	// since (ErrConflict here is only a share already ended).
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

// leaveShare is POST /v1/shares/{share_id}/leave: the grantee ends a share
// they hold (left, its grant revoked as for Stop sharing) or accepted
// (declined). Anyone but the grantee gets not_found; a share already
// ended answers as the first time (204).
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

// ---- the invitee's routes --------------------------------------------------

type invitationKind int

const (
	invitationLookup invitationKind = iota
	invitationAccept
	invitationDecline
)

// invitation is POST /v1/invitations/lookup, accept and decline: the
// invitee names the invitation by its link token or, for one addressed to
// their verified email at an email-trusted issuer, by its ID. An
// invitation bound to another address, or the user's own, is
// invitation_mismatch (S-08); anything unknown, spent or expired is
// not_found. Every refusal counts against the user's InvitationFailures,
// past which every attempt is refused, the right link included (S-09).
// Accepting a link invitation grants nothing: the owner confirms.
// Accepting one addressed to the user's email gives access (giveOnAccept),
// and the answer is the share as that left it: active, or accepted and
// waiting for the owner.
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
			h.invitationRefused(ctx, user, wall, "invitation_mismatch", from) // a refusal all the same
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

// invitationRefused counts a refused invitation attempt against the
// user's InvitationFailures and audits it, bounded so that the audit
// table cannot be flooded: share.invitation_refused for the first refusal
// in the user's window and for the one that reaches the limit (after it
// every attempt is rate_limited and counts nothing), with the refusal and
// the count so far as reason.
func (h *Hub) invitationRefused(ctx context.Context, user string, wall time.Time, code string, from store.From) {
	n := h.inviteFails.Add(user, wall)
	if n != 1 && n != InvitationFailures {
		return
	}
	h.audit(ctx, audit.Event{Type: audit.ShareInvitationRefused, ActorID: user, Reason: fmt.Sprintf("%s=%d", code, n),
		ClientIP: from.ClientIP, SessionSID: from.SessionSID})
}

// listShared is GET /v1/shared: Shared with me, and the invitations
// addressed to the user's verified email at an email-trusted issuer.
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

// ---- presence ----------------------------------------------------------------

// presenceOf is who is attached to the machine's terminals, and connected
// to its apps (mode use, from an engine at sharing apps' version, ADR-0013
// §9.1) (only one resource, if given), as its engine last reported it;
// online false, and nobody, when the engine is not connected at sharing's
// version. The engine's word
// names no one: an attachment is named (user_id, name) only if its user
// is the machine's owner or the grantee of an active share of that
// terminal; any other is an unnamed entry, so that a lying snapshot can
// neither put another user's name on the page nor pass itself off as
// someone the owner shared with. Participants see each other (ADR-0010
// §14 item 7), so a grantee's view names the other grantees too.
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
	granted := map[string]bool{} // resource + "/" + grantee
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

// terminalID reports a terminal ID as the wire contract writes one.
func terminalID(id string) bool { return terminalIDRE.MatchString(id) }

// appID reports an app ID as the wire contract writes one.
func appID(id string) bool { return appIDRE.MatchString(id) }

// shareableKind reports whether kind, a resource's kind in its machine's
// inventory, can be shared and agrees with the resource's ID.
func shareableKind(kind, id string) bool {
	return (kind == store.KindTerminal && terminalID(id)) || (kind == store.KindApp && appID(id))
}

// roleFits reports whether role goes with a resource of kind: Can view or
// Can type with a terminal, Can use with an app (ADR-0013 §4).
func roleFits(kind string, role protocol.Role) bool {
	switch kind {
	case store.KindTerminal:
		return role == protocol.RoleTerminalViewer || role == protocol.RoleTerminalTypist
	case store.KindApp:
		return role == protocol.RoleAppUser
	}
	return false
}

// appPresence reports an attachment the engine reports for an app (a
// session at sharing apps' version): one connection using it.
func appPresence(x wire.Attachment) bool { return appID(x.Resource) && x.Mode == wire.ModeUse }

// terminalPresence reports an attachment to a terminal, controlling or
// viewing.
func terminalPresence(x wire.Attachment) bool {
	return terminalID(x.Resource) && (x.Mode == "control" || x.Mode == "view")
}

// machinePresence is GET /v1/machines/{machine_id}/presence: the owner's.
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

// sharedPresence is GET /v1/shared/{share_id}/presence: the grantee's, of
// the shared terminal only, while the share is active.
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

// ---- reports -------------------------------------------------------------------

// createReport is POST /v1/reports (ADR-0010 §9): a party to a share
// reports it, naming the share and the other party. Who may report a
// share is the intake's grant check (owner, grantee, addressed invitee,
// or, with token, one holding an invitation's link who could accept with
// it); anyone else, an unknown share and a link that proves nothing are
// not_found, after the reporter's limits are charged. A link is one more
// invitation attempt (S-09): past InvitationFailures a report with one is
// rate_limited before it is looked at, and one that proves nothing counts
// as a failure, so this route probes links no faster than lookup. The
// link is neither stored nor spent: the invitee declines separately.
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
			// The invitee names the owner; whether they are the invitee
			// (by address or by link) is the grant check's to decide.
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
		// The refusal names the abuse mailbox, so the reporter can still
		// reach the operator (ADR-0011 §12.3).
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

// ---- guest connections -------------------------------------------------------

// createGuestConnection is POST /v1/connections with share_id (ADR-0010
// §6.4): the grantee's connection to a terminal shared with them. The
// decision is authz.Grantee's (an active, unexpired share of this user,
// for this machine and terminal, whose owner and machine are active);
// the machine's engine must be online at sharing's version and its grants
// reconciled; "Can type" needs a session authenticated within
// GuestTypeReauth (S-11); the owner's GuestConnections limit applies per
// terminal. Everything else is the uniform not_found, as for a terminal
// that does not exist (S-01, S-02). The permit is a guest permit (pv 2,
// grt the share) for terminal.view (Can view) or terminal.attach (Can
// type), and mode says which stream the frame opens. A shared app
// (ADR-0013, Can use) is connected to as a terminal is, with app.open and
// no mode, only where apps can be shared and only to an engine at sharing
// apps' version; its connections count under the same limits, per app.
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
	// The inventory's kind must be the share's (a terminal's share never
	// opens an app, nor the reverse); an app only where apps can be shared
	// (ADR-0013 §7.1).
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
		httpx.NotFound(w) // an engine that predates sharing admits no guest
		return
	case kind == store.KindApp && !a.appSharing():
		// Engines at 2 and 3 would admit an app guest without the controls
		// sharing an app needs (ADR-0013 §3 F1, §10.1): as if none.
		httpx.NotFound(w)
		return
	case !a.isReconciled():
		httpx.Problem(w, "unavailable") // until its grants are reconciled (ADR-0010 §6.4)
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
		// Can use: no mode, as the owner's app connection has none.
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
	// The grantee's own connections first: naming that limit is about
	// them. The terminal's, the owner's, tells them only that it is in
	// use, which presence shows them anyway.
	all, own := h.guestConnections(req.MachineID, req.Resource, p.User.ID, wall)
	if own >= GuestConnectionsPerPerson {
		httpx.LimitReached(w, LimitGuestConnectionsPerPerson)
		return
	}
	if over(e.GuestConnections, all) {
		httpx.LimitReached(w, LimitGuestConnections)
		return
	}
	// Through a share: the guest's shared pool (ADR-0015 §8.4), so that a
	// shared app holding the credentials it is given spends that pool's
	// quota and allowance only, never what the guest's own machines need.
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
	// The share is read again now that the connection is recorded: a
	// revocation that landed after the decision above found no connection
	// to close (sharesEnded), so this read is the one that sees it.
	if !h.guestStillAllowed(ctx, c, p.Session, h.now(), h.engine(c.machineID)) || !h.tabStillAllowed(ctx, c.tabID, c.jkt) {
		h.forget(issued.CID)
		h.revokePermits(req.MachineID, []string{issued.PermitID})
		httpx.NotFound(w)
		return
	}
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	h.audit(ctx, audit.Event{Type: audit.ShareConnected, ActorID: p.User.ID, TenantID: s.TenantID, MachineID: s.MachineID,
		GrantID: s.ID, GranteeID: p.User.ID, ResourceID: s.ResourceID, Reason: string(s.Role), SessionSID: p.Session.SID,
		ClientIP: ip})
	httpx.Reply(w, r, http.StatusCreated, "connection.create.response", wire.ConnectionCreateResponse{
		CID: issued.CID, Permit: issued.Permit, ICEServers: ice, Relay: note, Mode: mode,
		HostKey: wire.HostKey{Pub: protocol.EncodeBase64URL(t.Machine.PublicKey), KeyVersion: t.Machine.KeyVersion},
	})
}
