// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package sealed keeps the two documents each user's browsers encrypt, the names and the layout,
// and the wraps of the key they are under. The control plane has no key to them. It checks who asks,
// sizes, which key and which machines, and never what a document holds: only a browser can tell that
// one is damaged or forged.
package sealed

import (
	"bytes"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The largest names, the largest layout and the most wraps fit one body, so that a new key can
// always replace all of it at once.
const (
	MaxBody      = 240 << 10
	MaxNames     = 128 << 10
	MaxWorkspace = 32 << 10
	MaxWraps     = 200
	minDoc       = 4 << 10
)

const (
	// Stored writes of each document apart, so that a layout being dragged about never holds up a
	// rename. A browser that lost the race merges and writes again, which costs it none.
	WritesPerMinute   = 60
	AttemptsPerMinute = 240
	ReadsPerMinute    = 240
)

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

// The session's own, always: no request names whose documents it wants.
func ownerOf(p auth.Principal) store.SealedOwner {
	return store.SealedOwner{TenantID: p.Tenant.ID, UserID: p.User.ID}
}

func (s *Service) Get(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !s.reads.Allow(p.User.ID, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	cur, err := s.db.Sealed(r.Context(), ownerOf(p))
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "sealed.response", view(p.User.ID, cur))
}

// What is kept of a key that was replaced: a browser that reaches a machine with a wrap in it takes
// the names it holds into the current documents, then discards it.
func (s *Service) GetReplaced(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !s.reads.Allow(p.User.ID, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	old, err := s.db.SealedReplaced(r.Context(), ownerOf(p), generationOf(r))
	switch {
	case errors.Is(err, store.ErrNotFound):
		httpx.NotFound(w)
	case err != nil:
		httpx.Internal(w, r, err)
	default:
		httpx.Reply(w, r, http.StatusOK, "sealed.response", view(p.User.ID, old))
	}
}

func (s *Service) DiscardReplaced(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !s.attempts.Allow(p.User.ID, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	err := s.db.DropSealedReplaced(r.Context(), ownerOf(p), generationOf(r))
	switch {
	case errors.Is(err, store.ErrNotFound):
		httpx.NotFound(w)
	case err != nil:
		httpx.Internal(w, r, err)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// 0, which no key has, for anything that is not one.
func generationOf(r *http.Request) uint32 {
	n, err := strconv.ParseUint(r.PathValue("generation"), 10, 32)
	if err != nil {
		return 0
	}
	return uint32(n)
}

func (s *Service) Put(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !s.attempts.Allow(p.User.ID, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	v, ok := httpx.DecodeLimit(w, r, "sealed.put.request", MaxBody)
	if !ok {
		return
	}
	req := v.(*wire.SealedPutRequest)
	// A page left open as another user never writes over this user's documents, nor reads them from a 409.
	if req.UserID != p.User.ID {
		httpx.Problem(w, "user_mismatch")
		return
	}
	next, ok := read(req)
	if !ok {
		httpx.Problem(w, "bad_request")
		return
	}
	var limits []string
	if next.Names != nil {
		limits = append(limits, p.User.ID+"/names")
	}
	if next.Workspace != nil {
		limits = append(limits, p.User.ID+"/workspace")
	}
	// A peek, then a charge once stored: writes at once may overshoot together, which attempts bounds.
	for _, l := range limits {
		if s.writes.Exceeded(l, s.now()) {
			httpx.Problem(w, "rate_limited")
			return
		}
	}
	cur, stored, err := s.db.PutSealed(r.Context(), ownerOf(p), next, s.now())
	switch {
	case errors.Is(err, store.ErrNotFound):
		httpx.NotFound(w)
	case err != nil:
		httpx.Internal(w, r, err)
	case stored:
		for _, l := range limits {
			s.writes.Add(l, s.now())
		}
		var out wire.SealedPutResponse
		if next.Names != nil {
			out.NamesRevision = uint64(cur.Names.Revision)
		}
		if next.Workspace != nil {
			out.WorkspaceRevision = uint64(cur.Workspace.Revision)
		}
		httpx.Reply(w, r, http.StatusOK, "sealed.put.response", out)
	default:
		conflict(w, r, view(p.User.ID, cur))
	}
}

// The write, if it is one: at least one document, the wraps with the names and only with them, and
// everything in it under one key.
func read(req *wire.SealedPutRequest) (store.Sealed, bool) {
	var next store.Sealed
	if req.Names == nil && req.Workspace == nil || (req.Names != nil) != (req.Wraps != "") {
		return next, false
	}
	var ok bool
	if req.Names != nil {
		b, err := protocol.DecodeBase64URL(req.Wraps)
		if err != nil {
			return next, false
		}
		if next.Key, next.Wraps, ok = parseWraps(b); !ok {
			return next, false
		}
		if next.Names, ok = document(req.Names, MaxNames); !ok || !bytes.HasPrefix(next.Names.Blob, next.Key.ID[:]) {
			return next, false
		}
	}
	if req.Workspace != nil {
		if next.Workspace, ok = document(req.Workspace, MaxWorkspace); !ok ||
			next.Names != nil && !bytes.HasPrefix(next.Workspace.Blob, next.Key.ID[:]) {
			return next, false
		}
	}
	return next, true
}

// Only the sizes a browser pads to: another would say more of what is inside.
func document(d *wire.SealedDoc, most int) (*store.SealedDoc, bool) {
	b, err := protocol.DecodeBase64URL(d.Sealed)
	if err != nil || len(b) < minDoc || len(b) > most || len(b)&(len(b)-1) != 0 {
		return nil, false
	}
	// The contract bounds a revision to 2^53-1, so it fits an int64.
	return &store.SealedDoc{Revision: int64(d.Revision), Blob: b}, true
}

func view(user string, cur store.Sealed) wire.SealedResponse {
	doc := func(d *store.SealedDoc) *wire.SealedDoc {
		if d == nil {
			return nil
		}
		return &wire.SealedDoc{Revision: uint64(d.Revision), Sealed: protocol.EncodeBase64URL(d.Blob)}
	}
	out := wire.SealedResponse{UserID: user, Names: doc(cur.Names), Workspace: doc(cur.Workspace), Replaced: cur.Replaced}
	if cur.Names != nil {
		out.Wraps = protocol.EncodeBase64URL(encodeWraps(cur.Key, cur.Wraps))
	}
	return out
}

func conflict(w http.ResponseWriter, r *http.Request, cur wire.SealedResponse) {
	pr, err := wire.NewProblem("conflict")
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	b, err := wire.Encode(wire.ChanHTTP, wire.SealedConflict{Type: pr.Type, Title: pr.Title, Status: pr.Status,
		Code: pr.Code, UserID: cur.UserID, Names: cur.Names, Workspace: cur.Workspace, Wraps: cur.Wraps, Replaced: cur.Replaced})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(pr.Status)
	_, _ = w.Write(b)
}
