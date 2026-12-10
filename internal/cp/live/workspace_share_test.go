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

// SECURE (ADR-0015 §4.2, WB-08): a workspace pane is no grant. Carol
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
		t.Fatalf("SECURE: Carol opening Bob's share from her pane: %d %s (a share that does not exist: %d %s)",
			r.Status, r.Body, ghost.Status, ghost.Body)
	}
	w.ctl.Quiet(300 * time.Millisecond) // nothing reached the engine

	w.guest(w.bob.Signal(), act)
}
