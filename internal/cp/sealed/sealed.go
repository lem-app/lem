// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package sealed keeps each user's two documents that their browsers encrypt: the names and the
// layout. The control plane has no key to them. It checks who asks, sizes and machine IDs, and never
// what a document holds: only a browser can tell that one is damaged or forged.
package sealed

import (
	"errors"
	"net/http"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The wire contract's caps: the largest document with the most and largest wraps fits the body.
const (
	MaxBody   = 240 << 10
	MaxSealed = 128 << 10
	MaxWrap   = 256
	MaxWraps  = 128
)

// Per document, so that a layout being dragged about never holds up a rename. Only stored writes
// count to the first: the browser that lost the race merges and writes again.
const (
	WritesPerMinute   = 60
	AttemptsPerMinute = 4 * WritesPerMinute
	// Both documents together: one read can be 240 KiB.
	ReadsPerMinute = 240
)

var docs = map[string]bool{"names": true, "workspace": true}

type Service struct {
	db       *store.DB
	now      func() time.Time
	writes   *ratelimit.Window
	attempts *ratelimit.Window
	reads    *ratelimit.Window
}

func New(db *store.DB, now func() time.Time) *Service {
	return &Service{db: db, now: now, writes: ratelimit.New(WritesPerMinute, time.Minute),
		attempts: ratelimit.New(AttemptsPerMinute, time.Minute), reads: ratelimit.New(ReadsPerMinute, time.Minute)}
}

// The session's own, always: no request names whose document it wants.
func keyOf(r *http.Request, p auth.Principal) (store.SealedKey, bool) {
	doc := r.PathValue("doc")
	return store.SealedKey{TenantID: p.Tenant.ID, UserID: p.User.ID, Doc: doc}, docs[doc]
}

func (s *Service) Get(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	k, ok := keyOf(r, p)
	if !ok {
		httpx.NotFound(w)
		return
	}
	if !s.reads.Allow(p.User.ID, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	doc, err := s.db.SealedDoc(r.Context(), k)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "sealed_doc.response", view(k, doc))
}

func (s *Service) Put(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	k, ok := keyOf(r, p)
	if !ok {
		httpx.NotFound(w)
		return
	}
	limit := k.UserID + "/" + k.Doc
	if !s.attempts.Allow(limit, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	v, ok := httpx.DecodeLimit(w, r, "sealed_doc.put.request", MaxBody)
	if !ok {
		return
	}
	req := v.(*wire.SealedDocPutRequest)
	// A page left open as another user never writes over this user's document, nor reads it from a 409.
	if req.UserID != p.User.ID {
		httpx.Problem(w, "user_mismatch")
		return
	}
	next, ok := bytesOf(req)
	if !ok {
		httpx.Problem(w, "bad_request")
		return
	}
	// A peek, then a charge once stored: writes at once may overshoot together, which attempts bounds.
	if s.writes.Exceeded(limit, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	// The contract bounds revision to 2^53-1, so it fits an int64.
	cur, stored, err := s.db.PutSealedDoc(r.Context(), k, int64(req.Revision), next, s.now())
	switch {
	case errors.Is(err, store.ErrNotFound):
		httpx.NotFound(w)
	case err != nil:
		httpx.Internal(w, r, err)
	case stored:
		s.writes.Add(limit, s.now())
		httpx.Reply(w, r, http.StatusOK, "sealed_doc.put.response", wire.SealedDocPutResponse{Revision: uint64(cur.Revision)})
	default:
		conflict(w, r, view(k, cur))
	}
}

func bytesOf(req *wire.SealedDocPutRequest) (store.SealedDoc, bool) {
	var doc store.SealedDoc
	var err error
	if doc.Sealed, err = protocol.DecodeBase64URL(req.Sealed); err != nil || !within(doc.Sealed, MaxSealed) ||
		len(req.Wraps) > MaxWraps {
		return store.SealedDoc{}, false
	}
	seen := make(map[string]bool, len(req.Wraps))
	for _, x := range req.Wraps {
		b, err := protocol.DecodeBase64URL(x.Wrap)
		if err != nil || !within(b, MaxWrap) || seen[x.MachineID] {
			return store.SealedDoc{}, false
		}
		seen[x.MachineID] = true
		doc.Wraps = append(doc.Wraps, store.SealedWrap{MachineID: x.MachineID, Wrap: b})
	}
	return doc, true
}

func within(b []byte, most int) bool { return len(b) >= 1 && len(b) <= most }

func view(k store.SealedKey, doc store.SealedDoc) wire.SealedDocResponse {
	out := wire.SealedDocResponse{UserID: k.UserID, Doc: k.Doc, Revision: uint64(doc.Revision),
		Sealed: protocol.EncodeBase64URL(doc.Sealed), Wraps: make([]wire.SealedWrap, 0, len(doc.Wraps))}
	for _, x := range doc.Wraps {
		out.Wraps = append(out.Wraps, wire.SealedWrap{MachineID: x.MachineID, Wrap: protocol.EncodeBase64URL(x.Wrap)})
	}
	return out
}

func conflict(w http.ResponseWriter, r *http.Request, cur wire.SealedDocResponse) {
	pr, err := wire.NewProblem("conflict")
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	b, err := wire.Encode(wire.ChanHTTP, wire.SealedDocConflict{Type: pr.Type, Title: pr.Title, Status: pr.Status,
		Code: pr.Code, UserID: cur.UserID, Doc: cur.Doc, Revision: cur.Revision, Sealed: cur.Sealed, Wraps: cur.Wraps})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(pr.Status)
	_, _ = w.Write(b)
}
