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
// The document names resources by machine ID and resource ID, and in
// version 2 shares by share ID, checked for format only. Nothing here
// checks that the user owns them, and nothing needs to: a tab or pane
// grants nothing. Opening it asks POST /v1/connections, which authorises
// the machine and resource (and the share, whose machine and resource they
// must be) for the caller as it always does (an unknown and another user's
// resource get the same not_found), so a forged ID in the document gains
// nothing.
//
// The document is version 1 (tabs, two panes) or version 2 (ADR-0015 §4.2:
// workspaces of panes as flat cells). Both are accepted and stored as
// decoded; a user with nothing stored reads the empty version 1, so a
// dashboard that writes version 1 keeps working.
package workspace

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// MaxBody caps PUT /v1/workspace's body, read before it is parsed (the
// wire contract's max_bytes for workspace.put.request). The largest
// version-2 document the schema allows, 20 workspaces, 50 panes and 120
// cells at their longest, is about 24 KB (ADR-0015 §4.2, M-10): over the
// 16 KiB version 1 had, under this.
const MaxBody = 32 << 10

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

// CheckError is a version-2 state refused by one rule of ADR-0015 §4.3,
// Rule its number. It wraps ErrInvalid.
type CheckError struct {
	Rule int
	Why  string
}

func (e *CheckError) Error() string { return fmt.Sprintf("workspace: rule %d: %s", e.Rule, e.Why) }

func (e *CheckError) Unwrap() error { return ErrInvalid }

func refuse(rule int, format string, args ...any) error {
	return &CheckError{Rule: rule, Why: fmt.Sprintf(format, args...)}
}

// The tree's bounds (ADR-0015 §4.1, §4.8): a split's weights sum to
// WeightTotal over 2 to MaxChildren children; a workspace has at most
// MaxLeaves leaves, at most one of them the empty pane.
const (
	WeightTotal = 10000
	MaxChildren = 8
	MaxLeaves   = 8
)

// Check applies the rules the schema cannot say, for the state's version.
// Version 1: tab IDs are distinct; each pane is empty or names a tab of
// the state; the two panes are not the same tab; a single layout has no
// second pane and focus 0. Version 2: every rule of ADR-0015 §4.3
// (checkV2). A state is stored only if Check passes it.
func Check(st wire.WorkspaceState) error {
	switch {
	case st.V == 1 && st.V2 == nil:
		return checkV1(st)
	case st.V == 2 && st.V2 != nil:
		return checkV2(*st.V2)
	}
	return ErrInvalid
}

// checkV2 is ADR-0015 §4.3, rule by rule, each refusal a *CheckError
// naming its rule. Every rule is a security control (WB-08): the
// dashboard's normalisation always produces a document that passes, so a
// refusal here is a bug or a forged write, and nothing is stored.
func checkV2(d wire.WorkspaceStateV2) error {
	// 1. Workspace IDs are distinct; pane IDs are distinct; and no pane has
	// a workspace's ID (stricter than §4.3, which leaves the two sets apart:
	// nothing in the dashboard can then key one map, DOM id or drop target
	// by both and confuse them).
	seen := make(map[string]bool, len(d.Workspaces))
	for _, w := range d.Workspaces {
		if seen[w.ID] {
			return refuse(1, "workspace ID %s twice", w.ID)
		}
		seen[w.ID] = true
	}
	panes := make(map[string]bool, len(d.Panes))
	for _, p := range d.Panes {
		if panes[p.ID] {
			return refuse(1, "pane ID %s twice", p.ID)
		}
		if seen[p.ID] {
			return refuse(1, "pane ID %s is a workspace's", p.ID)
		}
		panes[p.ID] = true
	}
	// 2. Every cell's workspace is below the number of workspaces; cells are
	// grouped by workspace in ascending order; every workspace has a cell.
	// A cell names its own workspace, the one after it (its first cell), or
	// nothing else; the count of workspaces with cells is then exactly
	// theirs, so a cell on workspace n or past it is refused too.
	n := len(d.Workspaces)
	starts := make([]int, 0, n) // each workspace's first cell
	for i, c := range d.Cells {
		switch {
		case c.Workspace < len(starts)-1:
			return refuse(2, "cell %d on workspace %d after workspace %d's", i, c.Workspace, len(starts)-1)
		case c.Workspace > len(starts):
			return refuse(2, "cell %d on workspace %d before workspace %d has a cell", i, c.Workspace, len(starts))
		case c.Workspace == len(starts):
			starts = append(starts, i)
		}
	}
	if len(starts) != n {
		return refuse(2, "cells on %d workspaces of %d", len(starts), n)
	}
	// 3 to 5 per workspace, counting rule 6's leaves on the way.
	named := make(map[string]int, len(d.Panes))
	for w, s := range starts {
		e := len(d.Cells)
		if w+1 < n {
			e = starts[w+1]
		}
		if err := checkTree(w, d.Cells[s:e], panes, named); err != nil {
			return err
		}
	}
	// 6. Every pane is named by exactly one leaf (checkTree refused a leaf
	// naming no pane).
	for _, p := range d.Panes {
		if named[p.ID] != 1 {
			return refuse(6, "pane %s is in %d leaves", p.ID, named[p.ID])
		}
	}
	// 7. No two panes show the same terminal; no two panes have the same
	// share_id. Different terminals are each in their own pane.
	terms := make(map[[2]string]bool, len(d.Panes))
	shares := make(map[string]bool, len(d.Panes))
	for _, p := range d.Panes {
		if p.Kind == "terminal" {
			k := [2]string{p.MachineID, p.Ref}
			if terms[k] {
				return refuse(7, "terminal %s on %s in two panes", p.Ref, p.MachineID)
			}
			terms[k] = true
		}
		if p.ShareID != "" {
			if shares[p.ShareID] {
				return refuse(7, "share %s in two panes", p.ShareID)
			}
			shares[p.ShareID] = true
		}
	}
	return nil
}

// checkTree is rules 3 to 5 for workspace w's cells, in their order, and
// counts in named the leaves naming each pane (rule 6).
func checkTree(w int, cells []wire.WorkspaceCell, panes map[string]bool, named map[string]int) error {
	kids := make([]int, len(cells))
	sums := make([]int, len(cells))
	path := make([]int, 0, len(cells)) // the root to the previous cell
	leaves, empty := 0, 0
	for k, c := range cells {
		// 4. A cell has at most one of split and pane.
		if c.Split != "" && c.Pane != "" {
			return refuse(4, "workspace %d cell %d is a split and a leaf", w, k)
		}
		if k == 0 {
			// 3. The first cell has no parent and weight 10000.
			if c.Parent != nil {
				return refuse(3, "workspace %d: its first cell has a parent", w)
			}
			if c.Weight != WeightTotal {
				return refuse(3, "workspace %d: its root weighs %d", w, c.Weight)
			}
		} else {
			// 3. A later cell's parent is an earlier split cell of the same
			// workspace, and the cell is in pre-order: its parent is the cell
			// before it or an ancestor of that cell.
			if c.Parent == nil {
				return refuse(3, "workspace %d cell %d has no parent", w, k)
			}
			p := *c.Parent
			if p >= k {
				return refuse(3, "workspace %d cell %d: parent %d not before it", w, k, p)
			}
			if cells[p].Split == "" {
				return refuse(3, "workspace %d cell %d: parent %d is not a split", w, k, p)
			}
			for len(path) > 0 && path[len(path)-1] != p {
				path = path[:len(path)-1]
			}
			if len(path) == 0 {
				return refuse(3, "workspace %d cell %d: not in pre-order", w, k)
			}
			kids[p]++
			sums[p] += c.Weight
			// 4. A child split's direction differs from its parent's.
			if c.Split != "" && c.Split == cells[p].Split {
				return refuse(4, "workspace %d cell %d splits as its parent does", w, k)
			}
		}
		path = append(path, k)
		if c.Split != "" {
			continue
		}
		leaves++
		if c.Pane == "" {
			empty++
			continue
		}
		// 6. Every leaf's pane exists.
		if !panes[c.Pane] {
			return refuse(6, "workspace %d cell %d shows no pane of the document", w, k)
		}
		named[c.Pane]++
	}
	// 4. A split has 2 to 8 children whose weights sum to 10000.
	for k, c := range cells {
		if c.Split == "" {
			continue
		}
		if kids[k] < 2 || kids[k] > MaxChildren {
			return refuse(4, "workspace %d cell %d splits into %d", w, k, kids[k])
		}
		if sums[k] != WeightTotal {
			return refuse(4, "workspace %d cell %d's children weigh %d", w, k, sums[k])
		}
	}
	// 5. At most 8 leaves, at most 1 of them empty.
	if leaves > MaxLeaves {
		return refuse(5, "workspace %d has %d leaves", w, leaves)
	}
	if empty > 1 {
		return refuse(5, "workspace %d has %d empty panes", w, empty)
	}
	return nil
}

func checkV1(st wire.WorkspaceState) error {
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
