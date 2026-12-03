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

// Package workspace serves the user's dashboard workspace, one document per
// user, the same on every device (docs/design/dashboard-workspace.md §4):
// GET /v1/workspace and PUT /v1/workspace, both behind a live session (and
// PUT behind the exact-Origin rule, as every cookie route that changes
// state: server.HandleCookie).
//
// The document names resources by machine ID and resource ID, checked for
// format only. Nothing here checks that the user owns them, and nothing
// needs to: a tab grants nothing. Opening it asks POST /v1/connections,
// which authorises the machine and resource for the caller as it always
// does (an unknown and another user's resource get the same not_found), so
// a forged ID in the document gains nothing.
package workspace

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// MaxBody caps PUT /v1/workspace's body, read before it is parsed (the
// wire contract's max_bytes for workspace.put.request). 50 tabs fit well
// within it.
const MaxBody = 16 << 10

// WritesPerMinute bounds a user's stored writes. The dashboard writes at
// most about once a second while the workspace changes (debounced), so a
// client that keeps to that never meets it. Only writes that store count:
// a write refused as stale (409), which the dashboard merges and sends
// again, costs none of it.
const WritesPerMinute = 60

// AttemptsPerMinute bounds every PUT of a user, stored or not, so refused
// writes (stale, malformed, another user's) cannot run unbounded either.
// Four per stored write leaves room for the dashboard's conflict loop
// (a write, then at most a couple more after 409s).
const AttemptsPerMinute = 4 * WritesPerMinute

// Service serves the workspace document.
type Service struct {
	db       *store.DB
	now      func() time.Time
	writes   *ratelimit.Window
	attempts *ratelimit.Window
}

// New returns the service over db.
func New(db *store.DB, now func() time.Time) *Service {
	return &Service{db: db, now: now, writes: ratelimit.New(WritesPerMinute, time.Minute),
		attempts: ratelimit.New(AttemptsPerMinute, time.Minute)}
}

// Empty is the workspace of a user who has none stored.
func Empty() wire.WorkspaceState {
	return wire.WorkspaceState{V: 1, Tabs: []wire.WorkspaceTab{}, Layout: "single", Panes: []string{"", ""}, Focus: 0}
}

// Get handles GET /v1/workspace: the caller's own document, or revision 0
// and the empty state. There is no way to name another user's.
func (s *Service) Get(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	doc, err := s.db.Workspace(r.Context(), p.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	st, err := stateOf(doc)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "workspace.response",
		wire.WorkspaceResponse{UserID: p.User.ID, Revision: uint64(doc.Revision), State: st})
}

// Put handles PUT /v1/workspace: the state is stored only if the request
// is for the session's user and its revision is still the stored one;
// otherwise 403 user_mismatch, or 409 with what is stored.
//
// The order: every attempt counts against AttemptsPerMinute (429); the
// body (413, 400); the user (403 user_mismatch: a page left open as
// another user, after the browser's session changed, never writes over
// this user's document, nor reads it from a 409); the rules beyond the
// schema (400); the stored-write budget (429), charged only once the
// write stored.
func (s *Service) Put(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !s.attempts.Allow(p.User.ID, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	v, ok := httpx.DecodeLimit(w, r, "workspace.put.request", MaxBody)
	if !ok {
		return
	}
	req := v.(*wire.WorkspacePutRequest)
	if req.UserID != p.User.ID {
		httpx.Problem(w, "user_mismatch")
		return
	}
	if Check(req.State) != nil {
		httpx.Problem(w, "bad_request")
		return
	}
	// A peek, then a charge once stored: concurrent writes of one user may
	// pass the peek together and overshoot the budget by as many, which the
	// attempts limit bounds.
	if s.writes.Exceeded(p.User.ID, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	state, err := json.Marshal(req.State)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	// The contract bounds revision to 2^53-1 (u53), so it fits an int64.
	doc, stored, err := s.db.PutWorkspace(r.Context(), p.User.ID, int64(req.Revision), state, s.now())
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if stored {
		s.writes.Add(p.User.ID, s.now())
		httpx.Reply(w, r, http.StatusOK, "workspace.put.response", wire.WorkspacePutResponse{Revision: uint64(doc.Revision)})
		return
	}
	cur, err := stateOf(doc)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	conflict(w, r, p.User.ID, uint64(doc.Revision), cur)
}

// conflict answers 409: the conflict problem with the session's user and
// the stored revision and state as extension members, checked against the
// contract like any reply.
func conflict(w http.ResponseWriter, r *http.Request, userID string, rev uint64, st wire.WorkspaceState) {
	pr, err := wire.NewProblem("conflict")
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	b, err := wire.Encode(wire.ChanHTTP, wire.WorkspaceConflict{Type: pr.Type, Title: pr.Title, Status: pr.Status,
		Code: pr.Code, UserID: userID, Revision: rev, State: st})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(pr.Status)
	_, _ = w.Write(b)
}

// stateOf is the stored state, or the empty one when none is stored.
func stateOf(doc store.Workspace) (wire.WorkspaceState, error) {
	if doc.Revision == 0 {
		return Empty(), nil
	}
	var st wire.WorkspaceState
	if err := json.Unmarshal(doc.State, &st); err != nil {
		return wire.WorkspaceState{}, err
	}
	return st, nil
}

// ErrInvalid is what Check finds wrong with a state the schema accepts.
var ErrInvalid = errors.New("workspace: inconsistent state")

// Check applies the rules the schema cannot say: tab IDs are distinct;
// each pane is empty or names a tab of the state; the two panes are not
// the same tab; a single layout has no second pane and focus 0.
func Check(st wire.WorkspaceState) error {
	ids := make(map[string]bool, len(st.Tabs))
	for _, t := range st.Tabs {
		if ids[t.ID] {
			return ErrInvalid
		}
		ids[t.ID] = true
	}
	if len(st.Panes) != 2 {
		return ErrInvalid
	}
	for _, p := range st.Panes {
		if p != "" && !ids[p] {
			return ErrInvalid
		}
	}
	if st.Panes[0] != "" && st.Panes[0] == st.Panes[1] {
		return ErrInvalid
	}
	if st.Layout == "single" && (st.Panes[1] != "" || st.Focus != 0) {
		return ErrInvalid
	}
	return nil
}
