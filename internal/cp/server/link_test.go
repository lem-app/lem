// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"crypto/rand"
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/link"
	"github.com/lem-app/lem/internal/protocol"
)

func linkRID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return protocol.EncodeBase64URL(b)
}

func linkReply() map[string]any {
	return map[string]any{"mac": protocol.EncodeBase64URL(make([]byte, 32)), "sealed": protocol.EncodeBase64URL(make([]byte, 200))}
}

// A rid is its opener's: nobody else opens, reads or answers it, and a reply waits for the
// machine's first message.
func TestLinkOpen(t *testing.T) {
	t.Parallel()
	h := cptest.New(t)
	owner, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	other, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	rid := linkRID()
	if r := h.Do(cptest.Request{Method: http.MethodPost, Path: "/v1/links", Body: map[string]any{"rid": rid},
		Header: http.Header{"Origin": {cptest.Origin}}}); r.Status != http.StatusUnauthorized {
		t.Fatalf("opened without a session: %d", r.Status)
	}
	if r := owner.Do(http.MethodPost, "/v1/links", map[string]any{"rid": rid}); r.Status != http.StatusNoContent {
		t.Fatalf("open: %d %s", r.Status, r.Body)
	}
	if r := other.Do(http.MethodPost, "/v1/links", map[string]any{"rid": rid}); r.Error() != "conflict" {
		t.Fatalf("another user took an open rid: %d %s", r.Status, r.Error())
	}
	if r := owner.Do(http.MethodGet, "/v1/links/"+rid, nil); r.Status != http.StatusNoContent {
		t.Fatalf("before the machine's message: %d", r.Status)
	}
	if r := other.Do(http.MethodGet, "/v1/links/"+rid, nil); r.Error() != "not_found" {
		t.Fatalf("another user read the rid: %d", r.Status)
	}
	if r := other.Do(http.MethodPost, "/v1/links/"+rid+"/reply", linkReply()); r.Error() != "not_found" {
		t.Fatalf("another user replied: %d", r.Status)
	}
	if r := owner.Do(http.MethodPost, "/v1/links/"+rid+"/reply", linkReply()); r.Error() != "conflict" {
		t.Fatalf("a reply before the machine's message: %d %s", r.Status, r.Error())
	}
}

// Only machines meet at a rid: the routes by which one browser once handed another its trust
// are gone, so the control plane relays nothing between two browsers.
func TestNoRelayBetweenBrowsers(t *testing.T) {
	t.Parallel()
	h := cptest.New(t)
	owner, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	eng := h.NewEngine("203.0.113.9")
	rid := linkRID()
	if r := owner.Do(http.MethodPost, "/v1/links", map[string]any{"rid": rid}); r.Status != http.StatusNoContent {
		t.Fatalf("open: %d %s", r.Status, r.Body)
	}
	hello := map[string]any{"rid": rid, "kind": "browser", "keys": protocol.EncodeBase64URL(make([]byte, 130)),
		"mac": protocol.EncodeBase64URL(make([]byte, 32)), "sealed": protocol.EncodeBase64URL(make([]byte, 60))}
	for name, r := range map[string]*cptest.Response{
		"a browser's hello":       owner.Do(http.MethodPost, "/v1/links/"+rid+"/hello", hello),
		"a browser's reply poll":  owner.Do(http.MethodGet, "/v1/links/"+rid+"/reply", nil),
		"a hello with no session": eng.Post("/v1/link/hello", hello),
		"a poll by rid":           eng.Post("/v1/link/reply", map[string]any{"rid": rid}),
	} {
		if r.Status != http.StatusNotFound && r.Status != http.StatusMethodNotAllowed {
			t.Errorf("%s: %d %s", name, r.Status, r.Body)
		}
	}
}

func TestLinkOpenBounds(t *testing.T) {
	t.Parallel()
	h := cptest.New(t)
	owner, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	for i := 0; i < link.MaxOpenPerUser; i++ {
		if r := owner.Do(http.MethodPost, "/v1/links", map[string]any{"rid": linkRID()}); r.Status != http.StatusNoContent {
			t.Fatalf("open %d: %d %s", i, r.Status, r.Body)
		}
	}
	if r := owner.Do(http.MethodPost, "/v1/links", map[string]any{"rid": linkRID()}); r.Error() != "limit_reached" {
		t.Fatalf("one more than the bound: %d %s", r.Status, r.Error())
	}
	// The secret half of a token is never sent: a body that carries more than rid is refused.
	if r := owner.Do(http.MethodPost, "/v1/links", map[string]any{"rid": linkRID(), "secret": linkRID()}); r.Error() != "bad_request" {
		t.Fatalf("a body with a secret: %d %s", r.Status, r.Error())
	}
	h.Clock.Advance(link.TTL + time.Second)
	// Signed in again, since opening a line needs a recent sign-in: the bound is the user's.
	owner, _, _ = signedIn(t, h, "idp", cptest.Alice.Subject)
	if r := owner.Do(http.MethodPost, "/v1/links", map[string]any{"rid": linkRID()}); r.Status != http.StatusNoContent {
		t.Fatalf("open after the old ones ran out: %d %s", r.Status, r.Body)
	}
}
