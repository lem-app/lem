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

package server_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/workspace"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	wsTerm = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW"
	wsApp  = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VX"
	wsMach = "m_01JDX5Q0Z8K3M4N5P6R7S8T9MC"
)

// split is a valid two-pane workspace: a terminal and two tabs of one app.
func split() wire.WorkspaceState {
	return wire.WorkspaceState{V: 1, Tabs: []wire.WorkspaceTab{
		{ID: "tab_term0001", MachineID: wsMach, Kind: "terminal", Ref: wsTerm},
		{ID: "tab_app00001", MachineID: wsMach, Kind: "app", Ref: wsApp},
		{ID: "tab_app00002", MachineID: wsMach, Kind: "app", Ref: wsApp},
	}, Layout: "split", Panes: []string{"tab_term0001", "tab_app00002"}, Focus: 1}
}

// wsClient is a signed-in browser and its user's ID.
type wsClient struct {
	*cptest.Browser
	user string
}

func wsSignedIn(t *testing.T, h *cptest.Harness, sub string) wsClient {
	t.Helper()
	b, _, user := signedIn(t, h, "idp", sub)
	return wsClient{b, user}
}

// getWorkspace reads the document, which names the session's user.
func getWorkspace(t *testing.T, b wsClient) wire.WorkspaceResponse {
	t.Helper()
	got := cptest.Body[wire.WorkspaceResponse](t, b.Do(http.MethodGet, "/v1/workspace", nil), "workspace.response")
	if got.UserID != b.user {
		t.Fatalf("SECURE: the document of %s names user %q", b.user, got.UserID)
	}
	return got
}

// putWorkspace writes for the client's own user.
func putWorkspace(b wsClient, rev uint64, st wire.WorkspaceState) *cptest.Response {
	return b.Do(http.MethodPut, "/v1/workspace", map[string]any{"user_id": b.user, "revision": rev, "state": st})
}

func mustPut(t *testing.T, b wsClient, rev uint64, st wire.WorkspaceState) uint64 {
	t.Helper()
	r := putWorkspace(b, rev, st)
	if r.Status != http.StatusOK {
		t.Fatalf("PUT revision %d: %d %s", rev, r.Status, r.Body)
	}
	return cptest.Body[wire.WorkspacePutResponse](t, r, "workspace.put.response").Revision
}

// None stored: revision 0 and the empty state. Written: read back as
// written, the revision counting writes.
func TestWorkspaceRoundTrip(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	got := getWorkspace(t, a)
	if got.Revision != 0 || !reflect.DeepEqual(got.State, workspace.Empty()) {
		t.Fatalf("none stored: %+v", got)
	}
	if rev := mustPut(t, a, 0, split()); rev != 1 {
		t.Fatalf("first write: revision %d", rev)
	}
	got = getWorkspace(t, a)
	if got.Revision != 1 || !reflect.DeepEqual(got.State, split()) {
		t.Fatalf("read back: %+v", got)
	}
	// Another sign-in of the same user (another device) reads the same.
	other := wsSignedIn(t, h, cptest.Alice.Subject)
	if got := getWorkspace(t, other); got.Revision != 1 || !reflect.DeepEqual(got.State, split()) {
		t.Fatalf("another device: %+v", got)
	}
	if rev := mustPut(t, other, 1, workspace.Empty()); rev != 2 {
		t.Fatalf("second write: revision %d", rev)
	}
	if got := getWorkspace(t, a); got.Revision != 2 || len(got.State.Tabs) != 0 {
		t.Fatalf("after the other device's write: %+v", got)
	}
}

func TestWorkspaceSignedOutRefused(t *testing.T) {
	h := cptest.New(t)
	anon := wsClient{h.NewBrowser(), "u_01JDX5Q0Z8K3M4N5P6R7S8T9U1"}
	if r := anon.Do(http.MethodGet, "/v1/workspace", nil); r.Status != http.StatusUnauthorized || r.Error() != "unauthenticated" {
		t.Fatalf("SECURE: signed-out GET: %d %s", r.Status, r.Body)
	}
	if r := putWorkspace(anon, 0, split()); r.Status != http.StatusUnauthorized || r.Error() != "unauthenticated" {
		t.Fatalf("SECURE: signed-out PUT: %d %s", r.Status, r.Body)
	}
}

// One document per user: B reads its own (empty), and B's write lands on
// B's only, whatever revision B names.
func TestWorkspaceIsPerUser(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	b := wsSignedIn(t, h, cptest.Bob.Subject)
	mustPut(t, a, 0, split())
	if got := getWorkspace(t, b); got.Revision != 0 || len(got.State.Tabs) != 0 {
		t.Fatalf("SECURE: Bob read Alice's workspace: %+v", got)
	}
	// Alice's revision is 1; Bob naming it writes Bob's first, or conflicts
	// with Bob's own: never Alice's.
	r := putWorkspace(b, 1, workspace.Empty())
	if r.Status != http.StatusConflict || bytes.Contains(r.Body, []byte("tab_term0001")) {
		t.Fatalf("SECURE: Bob's write naming Alice's revision: %d %s", r.Status, r.Body)
	}
	mustPut(t, b, 0, workspace.Empty())
	if got := getWorkspace(t, a); got.Revision != 1 || !reflect.DeepEqual(got.State, split()) {
		t.Fatalf("SECURE: Bob's write changed Alice's workspace: %+v", got)
	}
}

// A stale revision stores nothing: 409 conflict, with what is stored.
func TestWorkspaceStaleRevisionConflicts(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	mustPut(t, a, 0, split())
	mustPut(t, a, 1, split())
	for _, rev := range []uint64{0, 1, 3, 1<<53 - 1} {
		r := putWorkspace(a, rev, workspace.Empty())
		if r.Status != http.StatusConflict || r.Header.Get("Content-Type") != "application/problem+json" {
			t.Fatalf("SECURE: revision %d over 2: %d %s", rev, r.Status, r.Body)
		}
		c := cptest.Body[wire.WorkspaceConflict](t, r, "workspace.conflict")
		if c.Code != "conflict" || c.UserID != a.user || c.Revision != 2 || !reflect.DeepEqual(c.State, split()) {
			t.Fatalf("conflict body: %+v", c)
		}
	}
	if got := getWorkspace(t, a); got.Revision != 2 || !reflect.DeepEqual(got.State, split()) {
		t.Fatalf("SECURE: a stale write was stored: %+v", got)
	}
}

// Refused bodies leave the stored document as it was.
func TestWorkspaceRefusesBadBodies(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	mustPut(t, a, 0, split())
	long := strings.Repeat("m", 255)
	var big strings.Builder
	for i := range 50 {
		if i > 0 {
			big.WriteString(",")
		}
		fmt.Fprintf(&big, `{"id":"tab_%08d","machine_id":"%s","kind":"terminal","ref":"%s"}`, i, long, wsTerm)
	}
	u := `"user_id":"` + a.user + `",`
	state := func(tabs, rest string) []byte {
		return []byte(`{` + u + `"revision":1,"state":{"v":1,"tabs":[` + tabs + `],` + rest + `}}`)
	}
	tab := func(id string) string {
		return `{"id":"` + id + `","machine_id":"` + wsMach + `","kind":"terminal","ref":"` + wsTerm + `"}`
	}
	ok := `"layout":"single","panes":["",""],"focus":0`
	if n := len(state(big.String(), ok)); n <= 16<<10 || n > workspace.MaxBody {
		t.Fatalf("50 tabs of the longest machine IDs: %d bytes", n)
	}
	for name, c := range map[string]struct {
		body   []byte
		status int
	}{
		"over 32 KiB":        {pad(state(big.String(), ok), workspace.MaxBody+1), http.StatusRequestEntityTooLarge},
		"not JSON":           {[]byte(`{` + u + `"revision":1,"state":`), http.StatusBadRequest},
		"unknown member":     {state("", ok+`,"rail":true`), http.StatusBadRequest},
		"a label":            {state(`{"id":"tab_00000001","machine_id":"`+wsMach+`","kind":"terminal","ref":"`+wsTerm+`","label":"x"}`, ok), http.StatusBadRequest},
		"kind and ref":       {state(`{"id":"tab_00000001","machine_id":"`+wsMach+`","kind":"terminal","ref":"`+wsApp+`"}`, ok), http.StatusBadRequest},
		"repeated tab ID":    {state(tab("tab_00000001")+","+tab("tab_00000001"), ok), http.StatusBadRequest},
		"pane of no tab":     {state(tab("tab_00000001"), `"layout":"single","panes":["tab_00000002",""],"focus":0`), http.StatusBadRequest},
		"one tab twice":      {state(tab("tab_00000001"), `"layout":"split","panes":["tab_00000001","tab_00000001"],"focus":0`), http.StatusBadRequest},
		"single, two panes":  {state(tab("tab_00000001")+","+tab("tab_00000002"), `"layout":"single","panes":["tab_00000001","tab_00000002"],"focus":0`), http.StatusBadRequest},
		"single, focus 1":    {state(tab("tab_00000001"), `"layout":"single","panes":["tab_00000001",""],"focus":1`), http.StatusBadRequest},
		"version 2":          {[]byte(`{` + u + `"revision":1,"state":{"v":2,"tabs":[],` + ok + `}}`), http.StatusBadRequest},
		"no revision":        {[]byte(`{` + u + `"state":{"v":1,"tabs":[],` + ok + `}}`), http.StatusBadRequest},
		"no user":            {[]byte(`{"revision":1,"state":{"v":1,"tabs":[],` + ok + `}}`), http.StatusBadRequest},
		"a duplicate member": {[]byte(`{` + u + `"revision":1,"revision":1,"state":{"v":1,"tabs":[],` + ok + `}}`), http.StatusBadRequest},
	} {
		if len(c.body) > workspace.MaxBody != (c.status == http.StatusRequestEntityTooLarge) {
			t.Fatalf("%s: a body of %d bytes", name, len(c.body))
		}
		r := a.Do(http.MethodPut, "/v1/workspace", c.body)
		if r.Status != c.status {
			t.Errorf("SECURE: %s: %d %s", name, r.Status, r.Body)
		}
	}
	// Not JSON by its type either.
	if r := a.DoHeader(http.MethodPut, "/v1/workspace", []byte(`{`+u+`"revision":1,"state":{"v":1,"tabs":[],`+ok+`}}`),
		http.Header{"Origin": {cptest.Origin}, "Content-Type": {"text/plain"}}); r.Status != http.StatusBadRequest {
		t.Errorf("SECURE: text/plain: %d %s", r.Status, r.Body)
	}
	if got := getWorkspace(t, a); got.Revision != 1 || !reflect.DeepEqual(got.State, split()) {
		t.Fatalf("SECURE: a refused body changed the workspace: %+v", got)
	}
}

// PUT changes state: the exact-Origin rule guards it, as every cookie
// route that does.
func TestWorkspaceWriteNeedsTheOrigin(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	body := map[string]any{"user_id": a.user, "revision": 0, "state": split()}
	for name, hdr := range map[string]http.Header{
		"no Origin":    {},
		"app origin":   {"Origin": {cptest.AppOrigin}},
		"cross-site":   {"Origin": {cptest.Origin}, "Sec-Fetch-Site": {"cross-site"}},
		"foreign site": {"Origin": {"https://evil.test"}},
	} {
		if r := a.DoHeader(http.MethodPut, "/v1/workspace", body, hdr); r.Status != http.StatusForbidden || r.Error() != "forbidden_origin" {
			t.Fatalf("SECURE: %s: %d %s", name, r.Status, r.Body)
		}
	}
	// A cross-site read is refused too (Fetch Metadata).
	if r := a.DoHeader(http.MethodGet, "/v1/workspace", nil, http.Header{"Sec-Fetch-Site": {"cross-site"}}); r.Status != http.StatusForbidden {
		t.Fatalf("SECURE: cross-site GET: %d %s", r.Status, r.Body)
	}
	if got := getWorkspace(t, a); got.Revision != 0 {
		t.Fatalf("SECURE: a write without the Origin was stored: %+v", got)
	}
}

// Stored writes are limited per user: 60 a minute, then 429 and nothing
// stored, and the other user is unaffected.
func TestWorkspaceWritesRateLimited(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	b := wsSignedIn(t, h, cptest.Bob.Subject)
	rev := uint64(0)
	for range workspace.WritesPerMinute {
		rev = mustPut(t, a, rev, split())
	}
	if r := putWorkspace(a, rev, workspace.Empty()); r.Status != http.StatusTooManyRequests || r.Error() != "rate_limited" {
		t.Fatalf("SECURE: write %d in a minute: %d %s", workspace.WritesPerMinute+1, r.Status, r.Body)
	}
	if got := getWorkspace(t, a); got.Revision != rev || len(got.State.Tabs) != 3 {
		t.Fatalf("the refused write was stored: %+v", got)
	}
	mustPut(t, b, 0, split())
	h.Clock.Advance(time.Minute + time.Second)
	mustPut(t, a, rev, workspace.Empty())
}

// Writes refused as stale cost no stored write: the dashboard's merge loop
// never uses up the budget. Every attempt still counts against the looser
// AttemptsPerMinute, so refused writes are bounded too: past it, 429 even
// for a write that would store, and nothing is stored.
func TestWorkspaceRefusedWritesBounded(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	rev := mustPut(t, a, 0, split())
	stale := workspace.AttemptsPerMinute - workspace.WritesPerMinute + 1
	for range stale {
		if r := putWorkspace(a, rev+5, workspace.Empty()); r.Status != http.StatusConflict {
			t.Fatalf("SECURE: stale writes used the stored-write budget: %d %s", r.Status, r.Body)
		}
	}
	// The conflicts used none of the 60: 58 more writes store (59 of 60).
	for range workspace.WritesPerMinute - 2 {
		rev = mustPut(t, a, rev, split())
	}
	if 1+stale+workspace.WritesPerMinute-2 != workspace.AttemptsPerMinute {
		t.Fatal("the attempts do not add up to the limit")
	}
	// Every attempt spent: the next is refused, though one stored write is
	// left in the budget.
	if r := putWorkspace(a, rev, workspace.Empty()); r.Status != http.StatusTooManyRequests || r.Error() != "rate_limited" {
		t.Fatalf("SECURE: attempt %d in a minute: %d %s", workspace.AttemptsPerMinute+1, r.Status, r.Body)
	}
	if got := getWorkspace(t, a); got.Revision != rev || len(got.State.Tabs) != 3 {
		t.Fatalf("SECURE: the refused attempt was stored: %+v", got)
	}
}

// The write names the user it is for: anyone but the session's user is
// refused, 403 user_mismatch, and nothing is stored for either user, even
// with the right revision. (A page left open as Bob after the browser's
// session became Alice's must not write Bob's workspace over Alice's.)
func TestWorkspaceWriteForAnotherUserRefused(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	b := wsSignedIn(t, h, cptest.Bob.Subject)
	mustPut(t, a, 0, split())
	mustPut(t, b, 0, workspace.Empty())
	for name, c := range map[string]struct {
		as   wsClient
		user string
	}{
		"Alice's session, Bob's ID": {a, b.user},
		"Bob's session, Alice's ID": {b, a.user},
	} {
		r := c.as.Do(http.MethodPut, "/v1/workspace", map[string]any{"user_id": c.user, "revision": 1, "state": workspace.Empty()})
		if r.Status != http.StatusForbidden || r.Error() != "user_mismatch" {
			t.Fatalf("SECURE: %s: %d %s", name, r.Status, r.Body)
		}
		if bytes.Contains(r.Body, []byte("tab_")) {
			t.Fatalf("SECURE: %s: the refusal carries a document: %s", name, r.Body)
		}
	}
	if got := getWorkspace(t, a); got.Revision != 1 || !reflect.DeepEqual(got.State, split()) {
		t.Fatalf("SECURE: a write for another user changed Alice's: %+v", got)
	}
	if got := getWorkspace(t, b); got.Revision != 1 || len(got.State.Tabs) != 0 {
		t.Fatalf("SECURE: a write for another user changed Bob's: %+v", got)
	}
}

// The document names resources by ID, checked for format only: a tab
// naming another user's machine and resource is stored, and gains nothing.
// Opening it asks POST /v1/connections, which refuses it exactly as an
// unknown machine.
func TestWorkspaceForgedTabGainsNothing(t *testing.T) {
	h := cptest.New(t, cptest.WithFastTiming)
	a := h.NewBrowser()
	a.Login("idp", cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, a, h.NewEngine("192.0.2.10"))
	ctl := m.Connect(t, h)
	m.Snapshot(t, ctl, 1, cptest.Terminal(wsTerm))
	if r := a.Connections(m.ID, wsTerm, "auto"); r.Status != http.StatusCreated {
		t.Fatalf("Alice's own: %d %s", r.Status, r.Body)
	}

	b := wsSignedIn(t, h, cptest.Bob.Subject)
	forged := wire.WorkspaceState{V: 1, Tabs: []wire.WorkspaceTab{{ID: "tab_forged01", MachineID: m.ID, Kind: "terminal", Ref: wsTerm}},
		Layout: "single", Panes: []string{"tab_forged01", ""}, Focus: 0}
	mustPut(t, b, 0, forged)
	if got := getWorkspace(t, b); !reflect.DeepEqual(got.State, forged) {
		t.Fatalf("Bob's document: %+v", got)
	}
	missing := b.Connections("m_01NOSUCHMACHINE0000000000", wsTerm, "auto")
	if r := b.Connections(m.ID, wsTerm, "auto"); r.Status != http.StatusNotFound || !bytes.Equal(r.Body, missing.Body) {
		t.Fatalf("SECURE: Bob opening the forged tab: %d %s", r.Status, r.Body)
	}
	ctl.Quiet(300 * time.Millisecond) // nothing reached the host
}

// pad puts spaces before body's last byte (its closing brace) until it is
// n bytes long: the same document, only longer.
func pad(body []byte, n int) []byte {
	if len(body) > n {
		panic(fmt.Sprintf("a body of %d bytes padded to %d", len(body), n))
	}
	out := append([]byte{}, body[:len(body)-1]...)
	out = append(out, bytes.Repeat([]byte(" "), n-len(body))...)
	return append(out, body[len(body)-1])
}

// v2Case is a case of protocol/vectors/wire/workspace-v2.json: a
// version-2 state the schema accepts and the rule of ADR-0015 §4.3 that
// refuses it (0: none).
type v2Case struct {
	ID   string `json:"id"`
	Rule int    `json:"rule"`
	JSON string `json:"json"`
}

func v2Cases(t *testing.T) map[string]v2Case {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "protocol", "vectors", "wire", "workspace-v2.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Cases []v2Case `json:"cases"`
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	out := map[string]v2Case{}
	for _, c := range f.Cases {
		out[c.ID] = c
	}
	return out
}

// putRaw is a write of a state given as JSON text, for the client's own
// user.
func putRaw(b wsClient, rev uint64, state string) []byte {
	return []byte(fmt.Sprintf(`{"user_id":%q,"revision":%d,"state":%s}`, b.user, rev, state))
}

// v2State decodes a vector's state as the CP's contract does.
func v2State(t *testing.T, c v2Case) wire.WorkspaceState {
	t.Helper()
	v, err := wire.Decode(wire.ChanHTTP, "workspace.put.request", []byte(`{"user_id":"u","revision":0,"state":`+c.JSON+`}`))
	if err != nil {
		t.Fatalf("%s: %v", c.ID, err)
	}
	return v.(*wire.WorkspacePutRequest).State
}

// Version 2 (ADR-0015 §4.2) is accepted, stored and read back as written,
// on every device, in the 409 too; a version-1 write replaces it, and a
// version-2 one the version 1 again.
func TestWorkspaceVersion2RoundTrip(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	cases := v2Cases(t)
	base := cases["base"]
	if r := a.Do(http.MethodPut, "/v1/workspace", putRaw(a, 0, base.JSON)); r.Status != http.StatusOK {
		t.Fatalf("version 2: %d %s", r.Status, r.Body)
	}
	want := v2State(t, base)
	got := getWorkspace(t, a)
	if got.Revision != 1 || !reflect.DeepEqual(got.State, want) {
		t.Fatalf("read back: %+v", got)
	}
	// What is answered is the document as sent.
	if r := a.Do(http.MethodGet, "/v1/workspace", nil); !bytes.Contains(r.Body, []byte(`"state":`+base.JSON+`}`)) {
		t.Fatalf("the stored document differs from the one sent: %s", r.Body)
	}
	other := wsSignedIn(t, h, cptest.Alice.Subject)
	if got := getWorkspace(t, other); got.Revision != 1 || !reflect.DeepEqual(got.State, want) {
		t.Fatalf("another device: %+v", got)
	}
	c := putWorkspace(other, 0, split())
	if c.Status != http.StatusConflict {
		t.Fatalf("stale: %d %s", c.Status, c.Body)
	}
	if body := cptest.Body[wire.WorkspaceConflict](t, c, "workspace.conflict"); body.Revision != 1 || !reflect.DeepEqual(body.State, want) {
		t.Fatalf("the conflict's document: %+v", body)
	}
	// A dashboard of an older build still writes version 1 over it.
	mustPut(t, other, 1, split())
	if got := getWorkspace(t, a); got.Revision != 2 || !reflect.DeepEqual(got.State, split()) {
		t.Fatalf("version 1 over version 2: %+v", got)
	}
	if r := a.Do(http.MethodPut, "/v1/workspace", putRaw(a, 2, cases["new-user"].JSON)); r.Status != http.StatusOK {
		t.Fatalf("version 2 over version 1: %d %s", r.Status, r.Body)
	}
	if got := getWorkspace(t, a); got.Revision != 3 || got.State.V != 2 {
		t.Fatalf("version 2 over version 1: %+v", got)
	}
}

// Every rule of ADR-0015 §4.3 holds at the endpoint (WB-08): each case of
// the shared vectors that breaks one is refused with 400, and nothing is
// stored; each that breaks none is stored. Which rule refuses which case is
// internal/cp/workspace's test; this one is that Put applies Check.
func TestWorkspaceVersion2ChecksRefuse(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	rev := mustPut(t, a, 0, split())
	refused := 0
	for _, c := range v2Cases(t) {
		r := a.Do(http.MethodPut, "/v1/workspace", putRaw(a, rev, c.JSON))
		if c.Rule == 0 {
			if r.Status != http.StatusOK {
				t.Fatalf("%s: %d %s", c.ID, r.Status, r.Body)
			}
			rev++
			continue
		}
		refused++
		if r.Status != http.StatusBadRequest || r.Error() != "bad_request" {
			t.Errorf("SECURE: %s (rule %d): %d %s", c.ID, c.Rule, r.Status, r.Body)
		}
		if got := getWorkspace(t, a); got.Revision != rev {
			t.Fatalf("SECURE: %s (rule %d) was stored: %+v", c.ID, c.Rule, got)
		}
	}
	if refused == 0 {
		t.Fatal("no refused case")
	}
}

// The body cap is 32 KiB (ADR-0015 M-10, required): the schema-maximal
// version-2 document, over 16 KiB, is stored; the same padded to 32 KiB
// exactly is stored; one byte more is 413, and nothing is stored.
func TestWorkspaceVersion2BodyCap(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	maximal := v2Cases(t)["maximal"]
	body := putRaw(a, 0, maximal.JSON)
	if len(body) <= 16<<10 {
		t.Fatalf("the schema-maximal document is %d bytes, not over 16 KiB", len(body))
	}
	if r := a.Do(http.MethodPut, "/v1/workspace", body); r.Status != http.StatusOK {
		t.Fatalf("SECURE: the schema-maximal document (%d bytes): %d %s", len(body), r.Status, r.Body)
	}
	if got := getWorkspace(t, a); got.Revision != 1 || !reflect.DeepEqual(got.State, v2State(t, maximal)) {
		t.Fatalf("the schema-maximal document read back: revision %d", got.Revision)
	}
	if r := a.Do(http.MethodPut, "/v1/workspace", pad(putRaw(a, 1, maximal.JSON), workspace.MaxBody)); r.Status != http.StatusOK {
		t.Fatalf("SECURE: a body of exactly %d bytes: %d %s", workspace.MaxBody, r.Status, r.Body)
	}
	r := a.Do(http.MethodPut, "/v1/workspace", pad(putRaw(a, 2, maximal.JSON), workspace.MaxBody+1))
	if r.Status != http.StatusRequestEntityTooLarge || r.Error() != "too_large" {
		t.Fatalf("SECURE: a body of %d bytes: %d %s", workspace.MaxBody+1, r.Status, r.Body)
	}
	if got := getWorkspace(t, a); got.Revision != 2 {
		t.Fatalf("SECURE: the oversized body was stored: revision %d", got.Revision)
	}
}

// A share_id grants nothing (ADR-0015 §4.2): a pane naming another user's
// machine and terminal through a share that is not the user's is stored,
// and opening it is the same not_found as an unknown machine.
func TestWorkspaceForgedShareGainsNothing(t *testing.T) {
	h := cptest.New(t, cptest.WithFastTiming, cptest.WithSharing)
	a := h.NewBrowser()
	a.Login("idp", cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, a, h.NewEngine("192.0.2.10"))
	ctl := m.Connect(t, h)
	m.Snapshot(t, ctl, 1, cptest.Terminal(wsTerm))

	b := wsSignedIn(t, h, cptest.Bob.Subject)
	forged := "shr_01JDX5Q0Z8K3M4N5P6R7S8T9FS"
	st := wire.WorkspaceState{V: 2, V2: &wire.WorkspaceStateV2{
		Workspaces: []wire.WorkspaceItem{{ID: "ws_forged1"}},
		Panes:      []wire.WorkspacePane{{ID: "pn_forged1", MachineID: m.ID, Kind: "terminal", Ref: wsTerm, ShareID: forged}},
		Cells:      []wire.WorkspaceCell{{Workspace: 0, Weight: workspace.WeightTotal, Pane: "pn_forged1"}},
	}}
	mustPut(t, b, 0, st)
	if got := getWorkspace(t, b); !reflect.DeepEqual(got.State, st) {
		t.Fatalf("Bob's document: %+v", got)
	}
	missing := b.GuestConnection(forged, "m_01NOSUCHMACHINE0000000000", wsTerm, "auto")
	if r := b.GuestConnection(forged, m.ID, wsTerm, "auto"); r.Status != http.StatusNotFound || !bytes.Equal(r.Body, missing.Body) {
		t.Fatalf("SECURE: Bob opening the forged pane: %d %s (an unknown machine: %d %s)", r.Status, r.Body, missing.Status, missing.Body)
	}
	ctl.Quiet(300 * time.Millisecond) // nothing reached the host
}
