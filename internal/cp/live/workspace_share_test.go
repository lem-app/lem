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

package live_test

import (
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/workspace"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// a workspace pane is no grant. Carol
// stores a version-2 pane naming a real, active share of Alice's terminal
// that is Bob's (a share ID leaks through links and screenshots): the CP
// stores it, format-checked only, and her connection with it is the same
// not_found as with a share that does not exist; nothing reaches the
// engine. Bob's own connection with it works, so the share is live.
func TestWorkspaceForeignShareGainsNothing(t *testing.T) {
	w := sharingSetup(t, false)
	act := w.give(w.bob, trm, "terminal.viewer")
	w.snap(item(act))

	carol, carolID := w.login("idp", cptest.Carol.Subject)
	st := wire.WorkspaceState{V: 2, V2: &wire.WorkspaceStateV2{
		Workspaces: []wire.WorkspaceItem{{ID: "ws_forged1"}},
		Panes:      []wire.WorkspacePane{{ID: "pn_forged1", MachineID: w.m.ID, Kind: "terminal", Ref: trm, ShareID: act.ID}},
		Cells:      []wire.WorkspaceCell{{Workspace: 0, Weight: workspace.WeightTotal, Pane: "pn_forged1"}},
	}}
	if r := carol.Do(http.MethodPut, "/v1/workspace", map[string]any{"user_id": carolID, "revision": 0, "state": st}); r.Status != http.StatusOK {
		t.Fatalf("Carol's PUT: %d %s", r.Status, r.Body)
	}
	got := cptest.Body[wire.WorkspaceResponse](t, carol.Do(http.MethodGet, "/v1/workspace", nil), "workspace.response")
	if got.UserID != carolID || !reflect.DeepEqual(got.State, st) {
		t.Fatalf("Carol's document: %+v", got)
	}

	ghost := carol.GuestConnection(noShare, w.m.ID, trm, "auto")
	if r := carol.GuestConnection(act.ID, w.m.ID, trm, "auto"); r.Status != http.StatusNotFound || !same(r, ghost) {
		t.Fatalf("Carol opening Bob's share from her pane: %d %s (a share that does not exist: %d %s)",
			r.Status, r.Body, ghost.Status, ghost.Body)
	}
	w.ctl.Quiet(300 * time.Millisecond) // nothing reached the engine

	w.guest(w.bob.Signal(), act)
}

// One resource is in at most one pane, whatever grants access to it. Bob
// holds two live shares of Alice's app: a document with a pane through each
// is refused exactly as two panes of one terminal are, and nothing is
// stored. One pane through either share is stored.
func TestWorkspaceSharedAppThroughTwoSharesInOnePane(t *testing.T) {
	w := appSetup(t, wire.VersionAppSharing, false)
	one, two := w.give(w.bob, app1, use), w.give(w.bob, app1, use)
	w.snap(item(one), item(two))
	for _, s := range []wire.ShareView{one, two} {
		if !w.h.Core.Hub.GuestStillAllowed(t.Context(), s.ID, w.bobID, w.aliceID, w.m.ID, app1, w.h.Clock.Now()) {
			t.Fatalf("share %s is not live", s.ID)
		}
	}
	twoPanes := func(a, b wire.WorkspacePane) wire.WorkspaceState {
		a.ID, b.ID = "pn_first01", "pn_second1"
		zero := 0
		return wire.WorkspaceState{V: 2, V2: &wire.WorkspaceStateV2{
			Workspaces: []wire.WorkspaceItem{{ID: "ws_main_01"}},
			Panes:      []wire.WorkspacePane{a, b},
			Cells: []wire.WorkspaceCell{{Workspace: 0, Weight: workspace.WeightTotal, Split: "row"},
				{Workspace: 0, Parent: &zero, Weight: 5000, Pane: a.ID}, {Workspace: 0, Parent: &zero, Weight: 5000, Pane: b.ID}},
		}}
	}
	put := func(st wire.WorkspaceState) *cptest.Response {
		return w.bob.Do(http.MethodPut, "/v1/workspace", map[string]any{"user_id": w.bobID, "revision": 0, "state": st})
	}
	term := wire.WorkspacePane{MachineID: w.m.ID, Kind: "terminal", Ref: trm}
	terminalTwice := put(twoPanes(term, term))
	if terminalTwice.Status != http.StatusBadRequest {
		t.Fatalf("one terminal in two panes: %d %s", terminalTwice.Status, terminalTwice.Body)
	}
	app := wire.WorkspacePane{MachineID: w.m.ID, Kind: "app", Ref: app1}
	through := func(s wire.ShareView) wire.WorkspacePane { p := app; p.ShareID = s.ID; return p }
	r := put(twoPanes(through(one), through(two)))
	if !same(r, terminalTwice) {
		t.Fatalf("one shared app through two shares in two panes: %d %s, want %d %s",
			r.Status, r.Body, terminalTwice.Status, terminalTwice.Body)
	}
	if got := cptest.Body[wire.WorkspaceResponse](t, w.bob.Do(http.MethodGet, "/v1/workspace", nil), "workspace.response"); got.Revision != 0 {
		t.Fatalf("stored: %+v", got)
	}
	other := wire.WorkspacePane{MachineID: w.m.ID, Kind: "terminal", Ref: trm2}
	if r := put(twoPanes(through(two), other)); r.Status != http.StatusOK {
		t.Fatalf("one pane through one share: %d %s", r.Status, r.Body)
	}
}
