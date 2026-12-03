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

package auth

import (
	"context"
	"math"
	"net/http"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// What Lem does itself for an account whose security is the provider's
// (ADR-0007 §3.4): sign out everywhere, the list of recent sign-ins, and a
// notice on every session for every machine added or re-keyed.

const (
	// NoticeWindow is how long a machine added or re-keyed is shown.
	NoticeWindow = 14 * 24 * time.Hour
	// MaxNotices and MaxSessionsListed cap what is returned (the wire
	// contract's max_items).
	MaxNotices        = 20
	MaxSessionsListed = 100
	// HistoryWindow and MaxHistory bound the sign-ins page's list of
	// machine changes, which an acknowledgement does not shorten.
	HistoryWindow = 90 * 24 * time.Hour
	MaxHistory    = 50
)

// LogoutAll handles POST /auth/logout-all for a signed-in user (the router
// has checked Origin and the empty body): every session of the user is
// revoked, this one included, and the revocation listener ends each one's
// connections and closes its signaling sockets (4001). No cookie is
// cleared: the one this request carried is revoked, hence inert, and a
// Set-Cookie could end a sign-in this browser made meanwhile (as for a
// bound logout, ADR-0003 §9.4). The dashboard then runs its own sign-out.
func (s *Service) LogoutAll(w http.ResponseWriter, r *http.Request, p Principal) {
	if !p.Authenticated() {
		httpx.Problem(w, "unauthenticated")
		return
	}
	ip, _ := httpx.ClientAddr(r, s.cfg.TrustProxyHeaders)
	ended, err := s.db.RevokeUserSessions(r.Context(), p.User.ID, s.now(), audit.Event{
		Type: audit.SessionRevoked, ClientIP: ip, Reason: "sign_out_everywhere",
	})
	if err != nil {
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

// Sessions handles GET /v1/sessions (session.list.response): the user's
// live sessions by their public sd_ discriminator, never the sid, with
// "this session" marked. There is no per-session revoke.
func (s *Service) Sessions(w http.ResponseWriter, r *http.Request, p Principal) {
	list, err := s.db.LiveSessionsOfUser(r.Context(), p.User.ID, s.now(), MaxSessionsListed)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	changes, more, err := s.machineChanges(r.Context(), p.Tenant.ID, s.now().Add(-HistoryWindow), 0, MaxHistory)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	out := wire.SessionListResponse{Provider: s.providerName(p.User.Issuer), Sessions: make([]wire.SessionInfo, 0, len(list)),
		MachineChanges: changes, MachineChangesMore: more}
	for _, sess := range list {
		out.Sessions = append(out.Sessions, wire.SessionInfo{
			SessionID:  SessionDiscriminator(sess.SID),
			SignedInAt: sess.CreatedAt.UnixMilli(),
			Network:    sess.CreatedNetwork,
			Agent:      sess.CreatedAgent,
			Current:    sess.SID == p.Session.SID,
		})
	}
	httpx.Reply(w, r, http.StatusOK, "session.list.response", out)
}

// providerName is the display name of the issuer a user signed in with.
func (s *Service) providerName(issuer string) string {
	for _, iss := range s.cfg.Issuers {
		if iss.URL == issuer {
			return iss.DisplayName
		}
	}
	return "Unknown provider"
}

// AckNotices handles POST /v1/notices/ack (notice.ack.request; the router
// has checked Origin): the user dismissed the banner, whose newest notice
// was seq (an audit event id: two confirmations in one second are still two
// cursors). The store bounds seq by the newest confirmation the tenant has,
// so an acknowledgement cannot hide a machine added after it (a huge seq
// would otherwise silence every later notice), and only ever moves it
// forward. The history on the sign-ins page is unchanged.
func (s *Service) AckNotices(w http.ResponseWriter, r *http.Request, p Principal) {
	v, ok := httpx.Decode(w, r, "notice.ack.request")
	if !ok {
		return
	}
	seq := v.(*wire.NoticeAckRequest).Seq
	if seq > math.MaxInt64 {
		seq = math.MaxInt64
	}
	ip, _ := httpx.ClientAddr(r, s.cfg.TrustProxyHeaders)
	if err := s.db.AckNotices(r.Context(), p.User.ID, p.Tenant.ID, int64(seq), s.now(), audit.Event{
		Type: audit.NoticesAcknowledged, TenantID: p.Tenant.ID, SessionSID: p.Session.SID, ClientIP: ip,
	}); err != nil {
		httpx.Internal(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// notices are me.response's banner lines: the tenant's machines added or
// re-keyed within NoticeWindow and after the user's acknowledged cursor,
// newest first, with the network their approval came from. When there are
// more than MaxNotices, the newest are returned and more is true: the
// banner says so, and an acknowledgement through the newest covers the
// older ones too (the history keeps them).
func (s *Service) notices(ctx context.Context, p Principal) (out []wire.MachineNotice, more bool, err error) {
	seen, err := s.db.NoticesSeen(ctx, p.User.ID)
	if err != nil {
		return nil, false, err
	}
	return s.machineChanges(ctx, p.Tenant.ID, s.now().Add(-NoticeWindow), seen, MaxNotices)
}

// machineChanges are the tenant's machines added or re-keyed at or after
// since and after the cursor afterSeq, newest first, at most limit; more
// says whether there were others.
func (s *Service) machineChanges(ctx context.Context, tenantID string, since time.Time, afterSeq int64, limit int) ([]wire.MachineNotice, bool, error) {
	ns, err := s.db.MachineNotices(ctx, tenantID, since, afterSeq, limit+1)
	if err != nil {
		return nil, false, err
	}
	more := len(ns) > limit
	if more {
		ns = ns[:limit]
	}
	var out []wire.MachineNotice
	for _, n := range ns {
		kind := "added"
		if n.Rekeyed {
			kind = "rekeyed"
		}
		// The name it had then; and, if it was renamed since, its name now.
		now := ""
		if n.CurrentAlias != n.Alias {
			now = n.CurrentAlias
		}
		out = append(out, wire.MachineNotice{Seq: uint64(n.Seq), Kind: kind, MachineID: n.MachineID, Alias: n.Alias,
			CurrentAlias: now, At: n.At.UnixMilli(), Network: httpx.Network(n.ApproverIP, 24, 48)})
	}
	return out, more, nil
}
