// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth

import (
	"context"
	"errors"
	"html"
	"log/slog"
	"net/http"
	"strings"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/store"
)

// A variable so that a test can plant its removal and watch a link complete in another session.
var linkSessionMatches = func(p Principal, linkSID string) bool {
	return p.Authenticated() && p.Session.SID == linkSID
}

// The provider's slug as an audit reason: a slug has no '_', so mapping '-' to it loses nothing.
func slugReason(slug string) string { return strings.ReplaceAll(slug, "-", "_") }

func (s *Service) emailTrustedIssuers() []string {
	var out []string
	for _, iss := range s.cfg.Issuers {
		if iss.EmailVerifiedTrusted {
			out = append(out, iss.URL)
		}
	}
	return out
}

// The callback of a link: p is the session the attempt named, checked before the code was spent.
func (s *Service) finishLink(w http.ResponseWriter, r *http.Request, p Principal, a store.LoginAttempt, c idClaims, ip string,
	fail func(audit.Type, string, string, string)) {
	ctx, now := r.Context(), s.now()
	iss, _ := s.cfg.Issuer(a.IssuerSlug)
	_, err := s.db.LinkIdentity(ctx, p.User.ID, store.Identity{
		Issuer: c.Issuer, Subject: c.Subject, Email: c.Email, EmailVerified: c.EmailVerified,
	}, now, audit.Event{Type: audit.IdentityLinked, ActorID: p.User.ID, TenantID: p.Tenant.ID, SessionSID: p.Session.SID,
		ClientIP: ip, Reason: slugReason(iss.Slug)})
	switch {
	case errors.Is(err, store.ErrIdentityTaken):
		s.recordLinkRefused(ctx, p, "identity_taken."+slugReason(iss.Slug), ip)
		linkRefused(w, "That "+iss.DisplayName+" account already signs in to another Lem account, "+
			"so it cannot be connected to this one. Accounts are never merged.")
		return
	case errors.Is(err, store.ErrIssuerLinked):
		s.recordLinkRefused(ctx, p, "issuer_linked."+slugReason(iss.Slug), ip)
		linkRefused(w, "This Lem account already has a "+iss.DisplayName+" account connected. "+
			"Disconnect it in Settings first.")
		return
	case err != nil:
		fail(audit.IdentityLinkFailed, "store", p.User.ID, p.Session.SID)
		return
	}
	http.Redirect(w, r, a.ReturnTo, http.StatusFound)
}

func (s *Service) recordLinkRefused(ctx context.Context, p Principal, reason, ip string) {
	if err := s.db.Record(ctx, audit.Event{Type: audit.IdentityLinkFailed, Reason: reason, ActorID: p.User.ID,
		SessionSID: p.Session.SID, ClientIP: ip}); err != nil {
		slog.Error("cp: audit", "err", err)
	}
}

// Disconnects the user's identity at the provider named by its slug. Its sessions end, this one
// too when it signed in with it. The last identity stays.
func (s *Service) Disconnect(w http.ResponseWriter, r *http.Request, p Principal) {
	if !p.Authenticated() {
		httpx.Problem(w, "unauthenticated")
		return
	}
	// Removing a way to sign in can lock the owner out: a stolen cookie alone must not do it.
	if !s.StepUpFresh(p.Session) {
		httpx.Problem(w, "reauth_required")
		return
	}
	iss, ok := s.cfg.Issuer(r.PathValue("provider"))
	if !ok {
		httpx.Problem(w, "not_found")
		return
	}
	ip, _ := httpx.ClientAddr(r, s.cfg.TrustProxyHeaders)
	ended, err := s.db.DisconnectIdentity(r.Context(), p.User.ID, iss.URL, s.cfg.SignUp != config.SignUpOpen, s.now(),
		audit.Event{Type: audit.IdentityUnlinked, ActorID: p.User.ID, TenantID: p.Tenant.ID, SessionSID: p.Session.SID,
			ClientIP: ip, Reason: slugReason(iss.Slug)},
		audit.Event{Type: audit.SessionRevoked, ClientIP: ip, Reason: "identity_disconnected"})
	switch {
	case errors.Is(err, store.ErrNotFound):
		httpx.Problem(w, "not_found")
		return
	case errors.Is(err, store.ErrLastIdentity), errors.Is(err, store.ErrNoEntryLeft):
		httpx.Problem(w, "conflict")
		return
	case err != nil:
		httpx.Internal(w, r, err)
		return
	}
	if s.onRevoked != nil {
		ctx := context.WithoutCancel(r.Context())
		for _, sess := range ended {
			s.onRevoked(ctx, sess)
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// The slugs of the configured providers the user has an identity at.
func (s *Service) connected(ctx context.Context, userID string) ([]string, error) {
	ids, err := s.db.IdentitiesOfUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	out := []string{}
	for _, iss := range s.cfg.Issuers {
		for _, id := range ids {
			if id.Issuer == iss.URL {
				out = append(out, iss.Slug)
				break
			}
		}
	}
	return out, nil
}

// Says no more than the person proved: that the address they verified at this provider is
// already verified on a Lem account. Neither that account nor its provider is named.
func accountExists(w http.ResponseWriter, provider string) {
	p := html.EscapeString(provider)
	page(w, http.StatusConflict, "You already have a Lem account",
		"Your "+p+" account's email address already belongs to a Lem account that signs in another way. "+
			"Nothing was created. Sign in the way you did before, then connect "+p+" in Settings.")
}

func linkRefused(w http.ResponseWriter, body string) {
	page(w, http.StatusConflict, "Not connected", html.EscapeString(body))
}

// No script, style or other origin, and nothing of the provider's answer.
func page(w http.ResponseWriter, status int, title, body string) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; form-action 'none'")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
		`<title>` + title + `</title><h1>` + title + `</h1><p>` + body + `</p>` +
		`<p><a href="/">Back to Lem</a></p>` + "\n"))
}
