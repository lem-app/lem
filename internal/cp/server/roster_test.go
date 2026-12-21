// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"net/http"
	"reflect"
	"strconv"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Shaped as entries; the control plane checks nothing in them, and its readers verify each.
func rosterTexts(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = `{"seq":` + strconv.Itoa(i) + `}`
	}
	return out
}

// One chain per account, written only over the version the writer read: two browsers writing at
// once leave one chain and a conflict, never a mix, and nobody reads another account's.
func TestRosterStoredPerAccountWithCompareAndSwap(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	b := wsSignedIn(t, h, cptest.Bob.Subject)
	got := cptest.Body[wire.RosterResponse](t, a.Do(http.MethodGet, "/v1/roster", nil), "roster.response")
	if got.Version != 0 || got.Entries != nil {
		t.Fatalf("nothing stored: %+v", got)
	}
	put := func(c wsClient, v uint64, entries []string) *cptest.Response {
		return c.Do(http.MethodPut, "/v1/roster", map[string]any{"version": v, "entries": entries})
	}
	if r := put(a, 0, rosterTexts(1)); r.Status != http.StatusOK || cptest.Body[wire.RosterPutResponse](t, r, "roster.put.response").Version != 1 {
		t.Fatalf("first write: %d %s", r.Status, r.Body)
	}
	if r := put(a, 1, rosterTexts(2)); r.Status != http.StatusOK {
		t.Fatalf("second write: %d %s", r.Status, r.Body)
	}
	// Another browser that read version 1 writes too late: told what is stored.
	r := put(a, 1, rosterTexts(3))
	if r.Status != http.StatusConflict {
		t.Fatalf("a stale write: %d %s", r.Status, r.Body)
	}
	c := cptest.Body[wire.RosterConflict](t, r, "roster.conflict")
	if c.Version != 2 || !reflect.DeepEqual(c.Entries, rosterTexts(2)) {
		t.Fatalf("conflict body: %+v", c)
	}
	got = cptest.Body[wire.RosterResponse](t, a.Do(http.MethodGet, "/v1/roster", nil), "roster.response")
	if got.Version != 2 || !reflect.DeepEqual(got.Entries, rosterTexts(2)) {
		t.Fatalf("stored: %+v", got)
	}
	if got := cptest.Body[wire.RosterResponse](t, b.Do(http.MethodGet, "/v1/roster", nil), "roster.response"); got.Version != 0 {
		t.Fatalf("another account reads %+v", got)
	}
	anon := h.NewBrowser()
	if r := anon.Do(http.MethodGet, "/v1/roster", nil); r.Status != http.StatusUnauthorized {
		t.Fatalf("signed out: %d", r.Status)
	}
	if r := put(a, 2, nil); r.Status != http.StatusBadRequest {
		t.Fatalf("an empty chain: %d %s", r.Status, r.Body)
	}
}
