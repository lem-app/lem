// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Nothing here checks that the user owns the IDs a document names, and nothing needs to: a pane grants
// nothing, and opening one asks POST /v1/connections, which authorises it. A user with nothing stored
// reads the empty version 1, so a dashboard that writes version 1 keeps working.
package workspace

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The wire contract's max_bytes for workspace.put.request.
const MaxBody = 32 << 10

// Only stored writes count: a stale write (409), which the dashboard merges and resends, costs none.
const WritesPerMinute = 60

// Four per stored write leaves room for the dashboard's conflict loop.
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

func Empty() wire.WorkspaceState {
	return wire.WorkspaceState{V: 1, Tabs: []wire.WorkspaceTab{}, Layout: "single", Panes: []string{"", ""}, Focus: 0}
}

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

// 403 user_mismatch: a page left open as another user never writes over this user's document,
// nor reads it from a 409.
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
	// A peek, then a charge once stored: concurrent writes may overshoot the budget together, which
	// the attempts limit bounds.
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

var ErrInvalid = errors.New("workspace: inconsistent state")

type CheckError struct {
	Rule int
	Why  string
}

func (e *CheckError) Error() string { return fmt.Sprintf("workspace: rule %d: %s", e.Rule, e.Why) }

func (e *CheckError) Unwrap() error { return ErrInvalid }

func refuse(rule int, format string, args ...any) error {
	return &CheckError{Rule: rule, Why: fmt.Sprintf(format, args...)}
}

const (
	WeightTotal = 10000
	MaxChildren = 8
	MaxLeaves   = 8
	MaxPanes    = 50
)

func Check(st wire.WorkspaceState) error {
	switch {
	case st.V == 1 && st.V2 == nil:
		return checkV1(st)
	case st.V == 2 && st.V2 != nil:
		return checkV2(*st.V2)
	}
	return ErrInvalid
}

// These keep an honest client's document consistent; none grants or withholds access.
func checkV2(d wire.WorkspaceStateV2) error {
	// Stricter than needed: nothing in the dashboard can then key one map, DOM id or drop target by both.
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
	n := len(d.Workspaces)
	starts := make([]int, 0, n)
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
	shown := make(map[string][]place, len(d.Panes))
	for w, s := range starts {
		e := len(d.Cells)
		if w+1 < n {
			e = starts[w+1]
		}
		if err := checkTree(w, d.Cells[s:e], panes, shown); err != nil {
			return err
		}
	}
	total := 0
	for _, p := range d.Panes {
		if err := checkPlaces(p.ID, shown[p.ID]); err != nil {
			return err
		}
		total += len(shown[p.ID])
	}
	if total > MaxPanes {
		return refuse(6, "%d leaves with a pane", total)
	}
	resources := make(map[[3]string]bool, len(d.Panes))
	shares := make(map[string]bool, len(d.Panes))
	for _, p := range d.Panes {
		if p.Kind == "terminal" || p.ShareID != "" {
			k := [3]string{p.Kind, p.MachineID, p.Ref}
			if resources[k] {
				return refuse(7, "%s %s on %s in two panes", p.Kind, p.Ref, p.MachineID)
			}
			resources[k] = true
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

type place struct{ workspace, away int }

func checkPlaces(pane string, at []place) error {
	if len(at) == 0 {
		return refuse(6, "pane %s is in no leaf", pane)
	}
	slices.SortFunc(at, func(a, b place) int { return cmp.Compare(a.away, b.away) })
	in := make(map[int]bool, len(at))
	for i, p := range at {
		if p.away != i {
			return refuse(6, "pane %s: away %d where %d is due", pane, p.away, i)
		}
		if in[p.workspace] {
			return refuse(6, "pane %s twice in workspace %d", pane, p.workspace)
		}
		in[p.workspace] = true
	}
	return nil
}

func checkTree(w int, cells []wire.WorkspaceCell, panes map[string]bool, shown map[string][]place) error {
	kids := make([]int, len(cells))
	sums := make([]int, len(cells))
	path := make([]int, 0, len(cells))
	leaves, empty := 0, 0
	for k, c := range cells {
		if c.Split != "" && (c.Pane != "" || c.Away != 0) {
			return refuse(4, "workspace %d cell %d is a split and a leaf", w, k)
		}
		if k == 0 {
			if c.Parent != nil {
				return refuse(3, "workspace %d: its first cell has a parent", w)
			}
			if c.Weight != WeightTotal {
				return refuse(3, "workspace %d: its root weighs %d", w, c.Weight)
			}
		} else {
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
			if c.Away != 0 {
				return refuse(6, "workspace %d cell %d is away with no pane", w, k)
			}
			empty++
			continue
		}
		if !panes[c.Pane] {
			return refuse(6, "workspace %d cell %d shows no pane of the document", w, k)
		}
		shown[c.Pane] = append(shown[c.Pane], place{w, c.Away})
	}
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
