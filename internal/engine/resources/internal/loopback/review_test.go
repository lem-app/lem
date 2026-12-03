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

package loopback

import (
	"context"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const testAppOrigin = "https://aabcdefghijklmnopqrst.u.lem.test"

// S6: names that CGI/WSGI/Rack-style servers fold to the dashed forms
// (HTTP_X_FORWARDED_FOR) are stripped too, in any case.
func TestT21UnderscoreSpellings(t *testing.T) {
	in := http.Header{}
	for _, k := range []string{"X_Forwarded_For", "x_forwarded_host", "X_Lem_Token", "X-Lem_Other", "X_Real_Ip",
		"FORWARDED", "Proxy_Authorization", "Keep_Alive", "Transfer_Encoding", "X_Nominated"} {
		in[k] = []string{"forged"}
	}
	in["Connection"] = []string{"x-nominated"}
	in["X_App_Header"] = []string{"kept"}
	out := FilterRequestHeaders(in, netip.Addr{})
	if len(out) != 1 || strings.Join(headerValues(out, "X_App_Header"), "") != "kept" {
		t.Fatalf("forwarded %v", out)
	}
}

// S7: listener_uid can pin only a UID observed on the listener now; the
// none pin needs a connect that succeeded with no row.
func TestS7ApprovalMustMatchObservation(t *testing.T) {
	ctx := context.Background()
	l := listen(t, "tcp4", "127.0.0.1:0")
	p := port(l)
	_ = l.Close()
	time.Sleep(50 * time.Millisecond)
	empty := fakeProc(t, nil, nil)
	if _, _, err := Choose(ctx, CreateRequest{Port: p, ListenerUID: &wire.ListenerUID{UID: other}}, me, empty); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Fatalf("unobserved UID pinned: %v", err)
	}
	if _, _, err := Choose(ctx, CreateRequest{Port: p, ListenerUID: &wire.ListenerUID{None: true}}, me, empty); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Fatalf("none pinned with nothing answering: %v", err)
	}
	if _, pin, err := Choose(ctx, CreateRequest{Port: p, ListenerUID: &wire.ListenerUID{UID: me}}, me, empty); err != nil || pin.UID != me {
		t.Fatalf("own UID with nothing listening: %+v %v", pin, err)
	}
}

// X18: a request path must be absolute.
func TestRoundTripPathMustBeAbsolute(t *testing.T) {
	u, _ := newUpstream(t, func(http.ResponseWriter, *http.Request) { t.Error("reached the upstream") })
	req, _ := http.NewRequest("GET", "http://x/", nil)
	req.URL = &url.URL{Path: "relative/x"}
	if _, err := u.RoundTrip(req); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Fatalf("relative path: %v", err)
	}
	if _, _, err := u.DialWebSocket(context.Background(), "relative", "", nil); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Fatalf("relative WebSocket path: %v", err)
	}
}

// X27: /proc/net rows are strict: too few fields, or a row without its
// "N:" slot, fail the table.
func TestProcNetRowStrictness(t *testing.T) {
	for _, bad := range []string{
		header + "\n   0: 0100007F:0277 00000000:0000 0A 00000000:00000000 00:00000000\n",
		header + "\n   0 0100007F:0277 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 1\n",
		header + "\n   0: 0100007F:0277 00000000:0000 A 00000000:00000000 00:00000000 00000000 0 0 1\n",
	} {
		if _, err := ParseProcNet([]byte(bad), false); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

// The Origin rule: the app's own origin is rewritten to the upstream's
// (Referer's origin part too); unsafe methods with any other Origin, null
// included, are refused before the upstream; safe methods with a foreign
// Origin pass unchanged; no Origin passes as is.
func TestOriginRule(t *testing.T) {
	type seen struct{ method, origin, referer string }
	got := make(chan seen, 16)
	u, target := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		got <- seen{r.Method, r.Header.Get("Origin"), r.Header.Get("Referer")}
	})
	up := "http://" + target.String()
	send := func(method, origin, referer string) (*seen, error) {
		req, _ := http.NewRequest(method, "http://x/p", nil)
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if referer != "" {
			req.Header.Set("Referer", referer)
		}
		resp, err := u.RoundTrip(req)
		if err != nil {
			return nil, err
		}
		_ = resp.Body.Close()
		s := <-got
		return &s, nil
	}
	if s, err := send("POST", testAppOrigin, testAppOrigin+"/page?q=1"); err != nil || s.origin != up || s.referer != up+"/page?q=1" {
		t.Fatalf("own origin: %+v %v", s, err)
	}
	if s, err := send("GET", "", testAppOrigin); err != nil || s.origin != "" || s.referer != up {
		t.Fatalf("own referer without origin: %+v %v", s, err)
	}
	if s, err := send("GET", "", testAppOrigin+".evil.test/x"); err != nil || s.referer != testAppOrigin+".evil.test/x" {
		t.Fatalf("lookalike referer rewritten: %+v %v", s, err)
	}
	for _, o := range []string{"https://evil.test", "null", testAppOrigin + ":444", "https://aotherotherotherother.u.lem.test", strings.ToUpper(testAppOrigin)} {
		for _, m := range []string{"POST", "PUT", "DELETE", "PATCH"} {
			if _, err := send(m, o, ""); resource.CodeOf(err) != resource.ErrPermissionDenied {
				t.Fatalf("%s with Origin %q: %v", m, o, err)
			}
		}
		if s, err := send("GET", o, ""); err != nil || s.origin != o {
			t.Fatalf("GET with foreign Origin %q: %+v %v", o, s, err)
		}
	}
	if s, err := send("POST", "", ""); err != nil || s.origin != "" {
		t.Fatalf("no Origin: %+v %v", s, err)
	}
	if len(got) != 0 {
		t.Fatal("a refused request reached the upstream")
	}
}

// A safe method carrying a method-override header is unsafe for the
// Origin rule (review 2): with a foreign Origin it is refused; with the
// app's own origin it is rewritten and forwarded.
func TestOriginRuleMethodOverride(t *testing.T) {
	hits := make(chan string, 4)
	u, target := newUpstream(t, func(w http.ResponseWriter, r *http.Request) { hits <- r.Header.Get("Origin") })
	for _, k := range []string{"X-HTTP-Method-Override", "X-Method-Override", "X-HTTP-Method", "x_http_method_override"} {
		req, _ := http.NewRequest("GET", "http://x/", nil)
		req.Header[k] = []string{"DELETE"}
		req.Header.Set("Origin", "https://evil.test")
		if _, err := u.RoundTrip(req); resource.CodeOf(err) != resource.ErrPermissionDenied {
			t.Fatalf("GET with %s and a foreign Origin: %v", k, err)
		}
	}
	req, _ := http.NewRequest("GET", "http://x/", nil)
	req.Header.Set("X-HTTP-Method-Override", "DELETE")
	req.Header.Set("Origin", testAppOrigin)
	resp, err := u.RoundTrip(req)
	if err != nil {
		t.Fatalf("own origin with an override: %v", err)
	}
	_ = resp.Body.Close()
	if o := <-hits; o != "http://"+target.String() || len(hits) != 0 {
		t.Fatalf("upstream saw Origin %q", o)
	}
}

// The Origin rule on WebSocket upgrades: a gorilla upgrader with its
// default same-origin CheckOrigin accepts the app's own origin through
// the engine; a foreign or null Origin is refused before the dial.
func TestOriginRuleWebSocket(t *testing.T) {
	var hits atomic.Int32
	up := websocket.Upgrader{} // default CheckOrigin: Origin host must equal Host
	u, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		c, err := up.Upgrade(w, r, nil)
		if err == nil {
			_ = c.Close()
		}
	})
	c, _, err := u.DialWebSocket(context.Background(), "/ws", "", http.Header{"Origin": {testAppOrigin}})
	if err != nil {
		t.Fatalf("own origin through a same-origin check: %v", err)
	}
	_ = c.Close()
	before := hits.Load()
	for _, o := range []string{"https://evil.test", "null", testAppOrigin + "/"} {
		if _, _, err := u.DialWebSocket(context.Background(), "/ws", "", http.Header{"Origin": {o}}); resource.CodeOf(err) != resource.ErrPermissionDenied {
			t.Fatalf("upgrade with Origin %q: %v", o, err)
		}
	}
	if hits.Load() != before {
		t.Fatal("a refused upgrade reached the upstream")
	}
}
