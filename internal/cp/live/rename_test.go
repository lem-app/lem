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
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func renamePath(id string) string { return "/v1/machines/" + id + "/rename" }

func rename(b *cptest.Browser, id, alias string) *cptest.Response {
	return b.Do(http.MethodPost, renamePath(id), map[string]string{"alias": alias})
}

func aliasOf(t *testing.T, w *world, id string) string {
	t.Helper()
	m, err := w.h.Core.DB.MachineByID(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	return m.Alias
}

func machinesOf(t *testing.T, b *cptest.Browser) map[string]wire.MachineSummary {
	t.Helper()
	ml := cptest.Body[wire.MachineListResponse](t, b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
	out := map[string]wire.MachineSummary{}
	for _, m := range ml.Machines {
		out[m.MachineID] = m
	}
	return out
}

// The owner renames a connected machine: 204, the list says the new
// alias, the rename is audited with both names and who, and nothing else
// happens: its connection, its engine's session and its key are as they
// were (the engine is never told its alias).
func TestMachineRename(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	establish(t, w, sig)
	before := aliasOf(t, w, w.m.ID)
	if r := rename(w.b, w.m.ID, "workstation"); r.Status != http.StatusNoContent || len(r.Body) != 0 {
		t.Fatalf("rename: %d %s", r.Status, r.Body)
	}
	if got := machinesOf(t, w.b)[w.m.ID]; got.Alias != "workstation" || got.Status != "active" || !got.Online {
		t.Fatalf("listed after the rename: %+v", got)
	}
	evs, err := w.h.Core.DB.AuditEvents(context.Background(), audit.MachineRenamed)
	if err != nil {
		t.Fatal(err)
	}
	_, tenant, user := w.b.Me()
	if len(evs) != 1 || evs[0].Alias != "workstation" || evs[0].PreviousAlias != before || evs[0].ActorID != user ||
		evs[0].TenantID != tenant || evs[0].MachineID != w.m.ID || evs[0].SessionSID == "" {
		t.Fatalf("machine.renamed: %+v", evs)
	}
	// Nothing reaches the engine, and the connection stays open.
	w.ctl.Quiet(300 * time.Millisecond)
	sig.Quiet(100 * time.Millisecond)
	m, _ := w.h.Core.DB.MachineByID(context.Background(), w.m.ID)
	if m.PolicyEpoch != 0 || m.KeyVersion != 1 {
		t.Fatalf("a rename touched the machine's grants: %+v", m)
	}

	// Its own name, recased: renamed. The same alias again: 204, nothing
	// recorded.
	if r := rename(w.b, w.m.ID, " WorkStation "); r.Status != http.StatusNoContent || aliasOf(t, w, w.m.ID) != " WorkStation " {
		t.Fatalf("recase: %d %s", r.Status, r.Body)
	}
	if r := rename(w.b, w.m.ID, " WorkStation "); r.Status != http.StatusNoContent {
		t.Fatalf("same alias: %d %s", r.Status, r.Body)
	}
	if n := audits(t, w, audit.MachineRenamed); n != 2 {
		t.Fatalf("%d machine.renamed events, want 2", n)
	}
}

// the machine notices name a machine as it was called when it
// was added. A rename after the notice does not change what it says: the
// alias stays the one at the confirmation, and the name now is added
// beside it, in /v1/me and in /v1/sessions.
func TestRenameKeepsTheNoticeName(t *testing.T) {
	parallel(t)
	w := setup(t)
	before := aliasOf(t, w, w.m.ID)
	if r := rename(w.b, w.m.ID, "innocent"); r.Status != http.StatusNoContent {
		t.Fatalf("rename: %d %s", r.Status, r.Body)
	}
	me := cptest.Body[wire.MeResponse](t, w.b.Do(http.MethodGet, "/v1/me", nil), "me.response")
	if len(me.Notices) != 1 || me.Notices[0].Alias != before || me.Notices[0].CurrentAlias != "innocent" {
		t.Fatalf("the notice after a rename: %+v", me.Notices)
	}
	sl := cptest.Body[wire.SessionListResponse](t, w.b.Do(http.MethodGet, "/v1/sessions", nil), "session.list.response")
	if len(sl.MachineChanges) != 1 || sl.MachineChanges[0].Alias != before || sl.MachineChanges[0].CurrentAlias != "innocent" {
		t.Fatalf("the machine change after a rename: %+v", sl.MachineChanges)
	}
	// Renamed back: the notice says only the name it had.
	if r := rename(w.b, w.m.ID, before); r.Status != http.StatusNoContent {
		t.Fatalf("rename back: %d %s", r.Status, r.Body)
	}
	me = cptest.Body[wire.MeResponse](t, w.b.Do(http.MethodGet, "/v1/me", nil), "me.response")
	if len(me.Notices) != 1 || me.Notices[0].Alias != before || me.Notices[0].CurrentAlias != "" {
		t.Fatalf("the notice renamed back: %+v", me.Notices)
	}
}

// A machine that is offline (never connected) is renamed the same way.
func TestMachineRenameOffline(t *testing.T) {
	parallel(t)
	w := setup(t)
	off := cptest.EnrollMachine(t, w.b, w.h.NewEngine("192.0.2.11"))
	if got := machinesOf(t, w.b)[off.ID]; got.Online {
		t.Fatalf("precondition: %+v", got)
	}
	if r := rename(w.b, off.ID, "cold storage"); r.Status != http.StatusNoContent || aliasOf(t, w, off.ID) != "cold storage" {
		t.Fatalf("offline rename: %d %s", r.Status, r.Body)
	}
}

// another account renaming the owner's machine gets the same
// not_found, byte for byte, as for a machine that does not exist, and the
// alias, the audit and the engine's session are untouched.
func TestMachineRenameByAnotherAccount(t *testing.T) {
	parallel(t)
	w := setup(t)
	before := aliasOf(t, w, w.m.ID)
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	theirs := rename(bob, w.m.ID, "pwned")
	none := rename(bob, "m_01J00000000000000000000000", "pwned")
	if theirs.Status != http.StatusNotFound || theirs.Status != none.Status || !bytes.Equal(theirs.Body, none.Body) {
		t.Fatalf("another account: %d %s; nonexistent: %d %s", theirs.Status, theirs.Body, none.Status, none.Body)
	}
	if got := aliasOf(t, w, w.m.ID); got != before {
		t.Fatalf("another account renamed the machine to %q", got)
	}
	if n := audits(t, w, audit.MachineRenamed); n != 0 {
		t.Fatalf("%d machine.renamed events", n)
	}
	w.ctl.Quiet(200 * time.Millisecond)
}

// A removed machine keeps the name it had: renaming it is the uniform
// not_found, as for any machine the owner no longer has.
func TestMachineRenameRevoked(t *testing.T) {
	parallel(t)
	w := setup(t)
	before := aliasOf(t, w, w.m.ID)
	if r := w.b.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	none := rename(w.b, "m_01J00000000000000000000000", "x")
	if r := rename(w.b, w.m.ID, "x"); r.Status != http.StatusNotFound || !bytes.Equal(r.Body, none.Body) {
		t.Fatalf("rename of a removed machine: %d %s", r.Status, r.Body)
	}
	if got := aliasOf(t, w, w.m.ID); got != before {
		t.Fatalf("a removed machine was renamed to %q", got)
	}
}

// Another of the tenant's active machines' alias, compared case-
// insensitively and trimmed, is 409 alias_taken and changes nothing; a
// removed machine's alias is free; another tenant's is free.
func TestMachineRenameTaken(t *testing.T) {
	parallel(t)
	w := setup(t)
	other := cptest.EnrollMachine(t, w.b, w.h.NewEngine("192.0.2.12"))
	otherAlias := aliasOf(t, w, other.ID)
	mine := aliasOf(t, w, w.m.ID)
	for _, alias := range []string{otherAlias, strings.ToUpper(otherAlias), " " + otherAlias + "  "} {
		r := rename(w.b, w.m.ID, alias)
		if r.Status != http.StatusConflict || r.Error() != "alias_taken" {
			t.Fatalf("%q: %d %s", alias, r.Status, r.Body)
		}
	}
	if aliasOf(t, w, w.m.ID) != mine {
		t.Fatal("a refused rename changed the alias")
	}
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bobs := cptest.EnrollMachine(t, bob, w.h.NewEngine("192.0.2.13"))
	if r := rename(bob, bobs.ID, mine); r.Status != http.StatusNoContent {
		t.Fatalf("another tenant's alias: %d %s", r.Status, r.Body)
	}
	if r := w.b.Do(http.MethodPost, revokePath(other.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	if r := rename(w.b, w.m.ID, otherAlias); r.Status != http.StatusNoContent {
		t.Fatalf("a removed machine's alias: %d %s", r.Status, r.Body)
	}
}

// A user's renames are rate-limited with their operations (60 a minute):
// two names in turn are refused once past it, 429 rate_limited, with the
// alias unchanged and nothing audited, so they cannot grow the audit
// without bound. Another user's budget is their own.
func TestMachineRenameRateLimited(t *testing.T) {
	parallel(t)
	w := setup(t)
	ok, limited := 0, false
	for i := 0; i < 200 && !limited; i++ {
		name := []string{"left", "right"}[i%2]
		r := rename(w.b, w.m.ID, name)
		switch {
		case r.Status == http.StatusNoContent:
			ok++
		case r.Status == http.StatusTooManyRequests && r.Error() == "rate_limited":
			limited = true
			if want := []string{"left", "right"}[(i+1)%2]; aliasOf(t, w, w.m.ID) != want {
				t.Fatalf("a refused rename changed the alias to %q", aliasOf(t, w, w.m.ID))
			}
		default:
			t.Fatalf("rename %d: %d %s", i, r.Status, r.Body)
		}
	}
	if !limited || ok != 60 {
		t.Fatalf("%d renames went through before the limit (limited: %v), want 60", ok, limited)
	}
	if n := audits(t, w, audit.MachineRenamed); n != ok {
		t.Fatalf("%d machine.renamed events for %d renames", n, ok)
	}
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bobs := cptest.EnrollMachine(t, bob, w.h.NewEngine("192.0.2.13"))
	if r := rename(bob, bobs.ID, "bobs"); r.Status != http.StatusNoContent {
		t.Fatalf("another user's rename: %d %s", r.Status, r.Body)
	}
}

// Two machines renamed to one alias at once: exactly one gets it.
func TestMachineRenameConcurrent(t *testing.T) {
	parallel(t)
	w := setup(t)
	ids := []string{w.m.ID}
	for _, ip := range []string{"192.0.2.14", "192.0.2.15", "192.0.2.16"} {
		ids = append(ids, cptest.EnrollMachine(t, w.b, w.h.NewEngine(ip)).ID)
	}
	codes := make([]int, len(ids))
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, id := range ids {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			codes[i] = rename(w.b, id, "the one").Status
		}()
	}
	close(start)
	wg.Wait()
	won := 0
	for _, c := range codes {
		switch c {
		case http.StatusNoContent:
			won++
		case http.StatusConflict:
		default:
			t.Fatalf("status %d", c)
		}
	}
	if won != 1 {
		t.Fatalf("%d renames to one alias succeeded: %v", won, codes)
	}
}

// The request: the exact Origin, a session, a label that is not blank;
// no step-up (a name grants nothing).
func TestMachineRenameChecks(t *testing.T) {
	parallel(t)
	w := setup(t)
	before := aliasOf(t, w, w.m.ID)
	if r := w.b.DoHeader(http.MethodPost, renamePath(w.m.ID), map[string]string{"alias": "x"}, http.Header{}); r.Status != http.StatusForbidden || r.Error() != "forbidden_origin" {
		t.Fatalf("no Origin: %d %s", r.Status, r.Body)
	}
	signedOut := w.h.NewBrowser()
	if r := rename(signedOut, w.m.ID, "x"); r.Status != http.StatusUnauthorized || r.Error() != "unauthenticated" {
		t.Fatalf("no session: %d %s", r.Status, r.Body)
	}
	for _, body := range []any{nil, map[string]string{}, map[string]string{"alias": ""}, map[string]string{"alias": "   "},
		map[string]string{"alias": "a#b"}, map[string]string{"alias": strings.Repeat("a", 65)},
		map[string]string{"alias": "x", "machine_id": w.m.ID}} {
		if r := w.b.Do(http.MethodPost, renamePath(w.m.ID), body); r.Status != http.StatusBadRequest || r.Error() != "bad_request" {
			t.Fatalf("body %v: %d %s", body, r.Status, r.Body)
		}
	}
	if got := aliasOf(t, w, w.m.ID); got != before {
		t.Fatalf("a refused request renamed the machine to %q", got)
	}
	w.h.Clock.Advance(11 * time.Minute) // past the re-authentication window
	if r := rename(w.b, w.m.ID, "later"); r.Status != http.StatusNoContent {
		t.Fatalf("a live session past the window: %d %s", r.Status, r.Body)
	}
}

// permitAct is a permit's act and res claims.
func permitAct(t *testing.T, permit string) string {
	t.Helper()
	payload, err := protocol.DecodeBase64URL(strings.Split(permit, ".")[1])
	if err != nil {
		t.Fatal(err)
	}
	var claims struct {
		Act string `json:"act"`
		Res string `json:"res"`
	}
	if err := json.Unmarshal(payload, &claims); err != nil {
		t.Fatal(err)
	}
	return claims.Act + " " + claims.Res
}

// terminal.rename and app.rename are relayed like any operation, under a
// permit whose act is the rename and whose resource is the one renamed.
// another account's rename of the owner's terminal is the
// uniform not_found, and nothing reaches the engine.
func TestResourceRenameRelay(t *testing.T) {
	parallel(t)
	w := setup(t)
	const app = "app_01JDX5Q0Z8K3M4N5P6R7S8T9A1"
	published := true
	w.m.Snapshot(t, w.ctl, 2, cptest.Terminal(trm), wire.InventoryItem{Ref: wire.Ref{Kind: "app", ID: app}, Label: "vite",
		CreatedAt: 1, UpdatedAt: 1, Upstream: &wire.Upstream{Kind: "loopback", Port: 5173, Family: "v4"},
		Published: &published, Reachability: "reachable"})
	for _, c := range []struct{ kind, target, want string }{
		{"terminal.rename", `{"kind":"terminal","id":"` + trm + `"}`, "terminal.rename " + trm},
		{"app.rename", `{"kind":"app","id":"` + app + `"}`, "app.rename " + app},
	} {
		doc := []byte(`{"key":"k-` + c.kind + `","kind":"` + c.kind + `","target":` + c.target + `,"args":{"label":"logs"}}`)
		resp := w.b.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": w.m.ID, "request": protocol.EncodeBase64URL(doc)})
		if resp.Status != http.StatusAccepted {
			t.Fatalf("%s: %d %s", c.kind, resp.Status, resp.Body)
		}
		req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
		if got := permitAct(t, req.Permit); got != c.want {
			t.Fatalf("%s: permit for %q", c.kind, got)
		}
	}
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	doc := protocol.EncodeBase64URL([]byte(`{"key":"k","kind":"terminal.rename","target":{"kind":"terminal","id":"` + trm + `"},"args":{"label":"pwned"}}`))
	theirs := bob.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": w.m.ID, "request": doc})
	none := bob.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": "m_01J00000000000000000000000", "request": doc})
	if theirs.Status != http.StatusNotFound || !bytes.Equal(theirs.Body, none.Body) {
		t.Fatalf("another account's terminal.rename: %d %s", theirs.Status, theirs.Body)
	}
	w.ctl.Quiet(300 * time.Millisecond)
}
