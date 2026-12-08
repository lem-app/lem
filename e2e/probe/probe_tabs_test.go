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

//go:build e2e

package probe

// Own tabs' switch (ADR-0014 §11, OT-19), from outside a browser: where
// own tabs are on (control.json: the switch on, frames cross-site) the
// dashboard offers them and a t host serves the shell; where they are off
// (the allowance lane: the switch off on the same cross-site layout; the
// samesite lane: the switch on, frames same-site, kept off by the site
// check) me.response says nothing of them, POST /v1/tabs and every t host
// API route are the dashboard's uniform not_found, a t host document is the
// refusal page any host Lem does not know gets, the dashboard's /tab/<label>
// is its page for any address, and the frames admit the dashboard alone.
// scripts/e2e.sh says which (LEM_E2E_OWN_TABS). The flows themselves are
// the browsers' (e2e/tests/specs/own-tabs.spec.ts).

import (
	"bytes"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/protocol"
)

func TestOwnTabs(t *testing.T) {
	on := os.Getenv("LEM_E2E_OWN_TABS") == "1"
	b := NewBrowser(t, top)
	b.Login(alice)
	_, me := b.Me()
	if me.OwnTab != on {
		t.Fatalf("SECURE: /v1/me own_tab %v where the lane's control plane has own tabs on=%v", me.OwnTab, on)
	}
	// Any resource of alice's: what a t host answers depends on its name
	// only, never on whether the resource exists.
	machine, resource := "m_01JDX5Q0Z8K3M4N5P6R7S8T9MC", "trm_01JDX5Q0Z8K3M4N5P6R7S8T9T1"
	core, err := protocol.OriginCore(top.CP, b.UserID, machine, resource)
	if err != nil {
		t.Fatal(err)
	}
	tHost, rHost := "t"+core+"."+top.Suffix, "r"+core+"."+top.Suffix
	tOrigin := "https://" + tHost
	doc := http.Header{"Sec-Fetch-Site": {"none"}, "Sec-Fetch-Mode": {"navigate"}, "Sec-Fetch-Dest": {"document"}}
	api := http.Header{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"cors"}, "Sec-Fetch-Dest": {"empty"}, "Origin": {tOrigin}}
	tDoc, tDocBody := b.Raw(http.MethodGet, tOrigin+"/", nil, doc)
	nonce, nonceBody := b.Raw(http.MethodPost, tOrigin+"/__lem/tab/nonce", nil, api)
	term, _ := b.Raw(http.MethodGet, "https://"+rHost+"/__bb/term", nil, http.Header{"Sec-Fetch-Site": {"cross-site"}, "Sec-Fetch-Mode": {"navigate"}, "Sec-Fetch-Dest": {"iframe"}})
	ancestors := ""
	for _, d := range strings.Split(term.Header.Get("Content-Security-Policy"), ";") {
		if d = strings.TrimSpace(d); strings.HasPrefix(d, "frame-ancestors ") {
			ancestors = d
		}
	}
	for _, r := range []*http.Response{tDoc, nonce} {
		if c := r.Header.Values("Set-Cookie"); len(c) > 0 {
			t.Fatalf("SECURE: a t host set a cookie: %q", c)
		}
	}

	if on {
		if tDoc.StatusCode != http.StatusOK || !bytes.Contains(tDocBody, []byte("/__lem/tab/")) {
			t.Fatalf("own tabs on: a t host's document is not the shell: %d %.200s", tDoc.StatusCode, tDocBody)
		}
		if nonce.StatusCode != http.StatusOK {
			t.Fatalf("own tabs on: the t host's nonce route: %d %s", nonce.StatusCode, nonceBody)
		}
		if ancestors != "frame-ancestors "+top.CP+" "+tOrigin {
			t.Fatalf("SECURE: own tabs on: a terminal frame's ancestors are %q, want the dashboard and its own t host only", ancestors)
		}
		return
	}

	// Off. A t host's document: Lem's one refusal page (what any host Lem
	// does not know gets), byte for byte the one a frame's own page gets at
	// top level. (No unknown name is asked: the egress check allows none.)
	q, qBody := b.Raw(http.MethodGet, "https://"+rHost+"/__bb/term", nil, doc)
	if q.StatusCode != http.StatusForbidden || !bytes.Contains(qBody, []byte("only works inside the Lem dashboard")) {
		t.Fatalf("precondition: a terminal's page at top level is not the refusal page: %d %.200s", q.StatusCode, qBody)
	}
	if tDoc.StatusCode != q.StatusCode || !bytes.Equal(tDocBody, qBody) || bytes.Contains(tDocBody, []byte("/__lem/tab/")) {
		t.Fatalf("SECURE: own tabs off: a t host's document %d %.200s, the refusal page %d %.200s", tDoc.StatusCode, tDocBody, q.StatusCode, qBody)
	}
	for _, p := range []string{"/__lem/tab/start", "/__lem/tab/land", "/some/path"} {
		r, body := b.Raw(http.MethodGet, tOrigin+p, nil, doc)
		if r.StatusCode != q.StatusCode || !bytes.Equal(body, qBody) {
			t.Fatalf("SECURE: own tabs off: a t host's %s: %d %.200s", p, r.StatusCode, body)
		}
	}
	// The dashboard's uniform not_found: an API route that never existed.
	ghostSt, ghost := b.APIRaw(http.MethodPost, "/v1/no-such-route", []byte("{}"))
	if ghostSt != http.StatusNotFound {
		t.Fatalf("precondition: a route that never existed: %d %s", ghostSt, ghost)
	}
	if nonce.StatusCode != ghostSt || !bytes.Equal(nonceBody, ghost) {
		t.Fatalf("SECURE: own tabs off: a t host's nonce route %d %s, the uniform not_found is %d %s", nonce.StatusCode, nonceBody, ghostSt, ghost)
	}
	for _, p := range []string{"/__lem/tab/session", "/__lem/tab/token", "/__lem/tab/connections"} {
		r, body := b.Raw(http.MethodPost, tOrigin+p, []byte("{}"), api)
		if r.StatusCode != ghostSt || !bytes.Equal(body, ghost) {
			t.Fatalf("SECURE: own tabs off: a t host's %s: %d %s", p, r.StatusCode, body)
		}
	}
	label := "t" + core
	for _, c := range []struct{ method, path string }{
		{http.MethodPost, "/v1/tabs"},
		{http.MethodPost, "/v1/tabs/copy"},
		{http.MethodGet, "/v1/tabs/resolve/" + label},
	} {
		st, body := b.APIRaw(c.method, c.path, []byte(`{"machine_id":"`+machine+`","resource":"`+resource+`"}`))
		if st != ghostSt || !bytes.Equal(body, ghost) {
			t.Fatalf("SECURE: own tabs off: %s %s: %d %s", c.method, c.path, st, body)
		}
	}
	// The dashboard's /tab/<label>: its page for any address it has no
	// route for, as before own tabs.
	page, pageBody := b.Raw(http.MethodGet, top.CP+"/tab/"+label, nil, doc)
	other, otherBody := b.Raw(http.MethodGet, top.CP+"/no-such-page", nil, doc)
	if page.StatusCode != other.StatusCode || !bytes.Equal(pageBody, otherBody) {
		t.Fatalf("own tabs off: /tab/<label> %d, another address %d: not the same page", page.StatusCode, other.StatusCode)
	}
	// A frame admits the dashboard alone.
	if ancestors != "frame-ancestors "+top.CP {
		t.Fatalf("SECURE: own tabs off: a terminal frame's ancestors are %q, want the dashboard alone", ancestors)
	}
}
