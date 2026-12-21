// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The account's roster of browsers, kept for its browsers and machines to read. Every entry is
// signed by a browser on the roster before it, and each reader takes only entries that extend
// what it holds: this service can withhold the latest chain or serve an older one, and can make
// no entry. So it checks nothing in the chain but its shape and size; the readers verify.
package roster

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The account's slot.
const Slot = "roster"

// The wire contract's max_bytes for roster.put.request.
const MaxBody = 192 << 10

// Only stored writes count; a stale write (409) costs none.
const WritesPerMinute = 60

const AttemptsPerMinute = 4 * WritesPerMinute

type Service struct {
	db       *store.DB
	now      func() time.Time
	writes   *ratelimit.Window
	attempts *ratelimit.Window
}

func New(db *store.DB, now func() time.Time) *Service {
	return &Service{db: db, now: now, writes: ratelimit.New(WritesPerMinute, time.Minute),
		attempts: ratelimit.New(AttemptsPerMinute, time.Minute)}
}

// The chain as stored; nil with none.
func Entries(ctx context.Context, db *store.DB, userID string) ([]string, uint64, error) {
	s, err := db.Sealed(ctx, userID, "", Slot)
	if err != nil || s.Version == 0 {
		return nil, 0, err
	}
	var entries []string
	if err := json.Unmarshal(s.Blob, &entries); err != nil {
		return nil, 0, err
	}
	return entries, uint64(s.Version), nil
}

func (s *Service) Get(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	entries, v, err := Entries(r.Context(), s.db, p.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "roster.response", wire.RosterResponse{Version: v, Entries: entries})
}

func (s *Service) Put(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !s.attempts.Allow(p.User.ID, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	v, ok := httpx.DecodeLimit(w, r, "roster.put.request", MaxBody)
	if !ok {
		return
	}
	req := v.(*wire.RosterPutRequest)
	if s.writes.Exceeded(p.User.ID, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	blob, err := json.Marshal(req.Entries)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if len(blob) > store.MaxSealedBlob {
		httpx.Problem(w, "bad_request")
		return
	}
	cur, stored, err := s.db.PutSealed(r.Context(), p.User.ID, "", Slot, int64(req.Version), blob)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if stored {
		s.writes.Add(p.User.ID, s.now())
		httpx.Reply(w, r, http.StatusOK, "roster.put.response", wire.RosterPutResponse{Version: uint64(cur.Version)})
		return
	}
	var entries []string
	if err := json.Unmarshal(cur.Blob, &entries); err != nil {
		httpx.Internal(w, r, err)
		return
	}
	pr, err := wire.NewProblem("conflict")
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	b, err := wire.Encode(wire.ChanHTTP, wire.RosterConflict{Type: pr.Type, Title: pr.Title, Status: pr.Status,
		Code: pr.Code, Version: uint64(cur.Version), Entries: entries})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(pr.Status)
	_, _ = w.Write(b)
}
