// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth

import (
	"cmp"
	"context"
	"errors"
	"math"
	"net/http"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	NoticeWindow      = 14 * 24 * time.Hour
	MaxNotices        = 20
	MaxSessionsListed = 100
	HistoryWindow     = 90 * 24 * time.Hour
	MaxHistory        = 50
)

// No cookie is cleared: the one this request carried is revoked, and a Set-Cookie could end
// a sign-in this browser made meanwhile.
func (s *Service) LogoutAll(w http.ResponseWriter, r *http.Request, p Principal) {
	s.endSessions(w, r, p, "sign_out_everywhere", s.db.RevokeUserSessions)
}

// LogoutOthers ends every session of the user but the one that asks. A copy of its cookie is that same
// session, and lasts until the next step-up or Trust.
func (s *Service) LogoutOthers(w http.ResponseWriter, r *http.Request, p Principal) {
	// It spares whoever asks: a stolen cookie alone could keep ending the owner's sign-ins, the one that
	// would end it included.
	if !s.StepUpFresh(p.Session) {
		httpx.Problem(w, "reauth_required")
		return
	}
	s.endSessions(w, r, p, "sign_out_others",
		func(ctx context.Context, userID string, now time.Time, e audit.Event) ([]store.Session, error) {
			return s.db.RevokeOtherSessions(ctx, userID, p.Session.SID, now, e)
		})
}

func (s *Service) endSessions(w http.ResponseWriter, r *http.Request, p Principal, reason string,
	revoke func(context.Context, string, time.Time, audit.Event) ([]store.Session, error)) {
	if !p.Authenticated() {
		httpx.Problem(w, "unauthenticated")
		return
	}
	ip, _ := httpx.ClientAddr(r, s.cfg.TrustProxyHeaders)
	ended, err := revoke(r.Context(), p.User.ID, s.now(), audit.Event{
		Type: audit.SessionRevoked, ClientIP: ip, Reason: reason,
	})
	if errors.Is(err, store.ErrNotFound) {
		httpx.Problem(w, "unauthenticated")
		return
	}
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

func (s *Service) shortAbsolute() time.Duration {
	return min(s.cfg.SessionAbsolute, s.cfg.ShortSessionAbsolute)
}

func (s *Service) trustUntil(steppedUp time.Time) time.Time {
	return steppedUp.Add(min(s.cfg.ReauthWindow, config.TrustWindow))
}

// Trust makes the session that asks a long one: once after each step-up, and only soon after it. The
// sign-in does not count, however recent: its person may have left the question open and gone.
func (s *Service) Trust(w http.ResponseWriter, r *http.Request, _ Principal) {
	value := token.Secret()
	s.answerTrust(w, r, "reauth_required", value, func(old []byte, now time.Time, ip string) (store.Session, error) {
		return s.db.TrustSession(r.Context(), old, token.HashString(value), now, s.cfg.SessionIdle, s.cfg.SessionAbsolute,
			audit.Event{Type: audit.SessionTrusted, ClientIP: ip})
	})
}

// Untrust is both a no and a change of mind. It needs no step-up: it only takes away.
func (s *Service) Untrust(w http.ResponseWriter, r *http.Request, p Principal) {
	if s.onUntrust != nil {
		s.onUntrust(p.Session.SID)
	}
	value, _ := cookieValue(r, SessionCookie)
	s.answerTrust(w, r, "unauthenticated", value, func(old []byte, now time.Time, ip string) (store.Session, error) {
		sess, tabs, err := s.db.UntrustSession(r.Context(), old, now, s.shortAbsolute(),
			audit.Event{Type: audit.SessionUntrusted, ClientIP: ip})
		if s.onTabsEnded != nil {
			s.onTabsEnded(tabs)
		}
		return sess, err
	})
}

func (s *Service) answerTrust(w http.ResponseWriter, r *http.Request, refusal, value string,
	answer func(old []byte, now time.Time, ip string) (store.Session, error)) {
	old, _ := cookieValue(r, SessionCookie)
	ip, _ := httpx.ClientAddr(r, s.cfg.TrustProxyHeaders)
	now := s.now()
	sess, err := answer(token.HashString(old), now, ip)
	if errors.Is(err, store.ErrNotFound) {
		httpx.Problem(w, refusal)
		return
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	setSessionCookie(w, value, sess, now)
	w.WriteHeader(http.StatusNoContent)
}

// What the page may offer. TrustSession decides.
func canTrust(sess store.Session, now time.Time) bool {
	return sess.Short && sess.TrustUntil != nil && now.Unix() < sess.TrustUntil.Unix() && sess.LastAuthAt.Unix() <= now.Unix()
}

func shortSession(sess store.Session) *wire.ShortSession {
	if !sess.Short {
		return nil
	}
	return &wire.ShortSession{EndsAt: sess.AbsoluteExpireAt.UnixMilli()}
}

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
	connected, err := s.connected(r.Context(), p.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	out := wire.SessionListResponse{Provider: s.providerName(cmp.Or(p.Session.Issuer, p.User.Issuer)),
		Sessions: make([]wire.SessionInfo, 0, len(list)), MachineChanges: changes, MachineChangesMore: more, Connected: connected}
	for _, sess := range list {
		out.Sessions = append(out.Sessions, wire.SessionInfo{
			SessionID:  SessionDiscriminator(sess.SID),
			SignedInAt: sess.CreatedAt.UnixMilli(),
			Network:    sess.CreatedNetwork,
			Agent:      sess.CreatedAgent,
			Current:    sess.SID == p.Session.SID,
			Short:      sess.Short,
		})
	}
	httpx.Reply(w, r, http.StatusOK, "session.list.response", out)
}

func (s *Service) providerName(issuer string) string {
	for _, iss := range s.cfg.Issuers {
		if iss.URL == issuer {
			return iss.DisplayName
		}
	}
	return "Unknown provider"
}

// The store bounds seq by the tenant's newest confirmation, so a huge seq cannot silence
// every later notice.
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

func (s *Service) notices(ctx context.Context, p Principal) (out []wire.MachineNotice, more bool, err error) {
	seen, err := s.db.NoticesSeen(ctx, p.User.ID)
	if err != nil {
		return nil, false, err
	}
	return s.machineChanges(ctx, p.Tenant.ID, s.now().Add(-NoticeWindow), seen, MaxNotices)
}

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
		now := ""
		if n.CurrentAlias != n.Alias {
			now = n.CurrentAlias
		}
		out = append(out, wire.MachineNotice{Seq: uint64(n.Seq), Kind: kind, MachineID: n.MachineID, Alias: n.Alias,
			CurrentAlias: now, At: n.At.UnixMilli(), Network: httpx.Network(n.ApproverIP, 24, 48)})
	}
	return out, more, nil
}
