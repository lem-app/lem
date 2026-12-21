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
	"github.com/lem-app/lem/internal/protocol/wire"
)

func linkRID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return protocol.EncodeBase64URL(b)
}

func linkHello(rid string) map[string]any {
	return map[string]any{"rid": rid, "kind": "machine",
		"keys":   protocol.EncodeBase64URL(make([]byte, 32+2+28+4)),
		"mac":    protocol.EncodeBase64URL(make([]byte, 32)),
		"sealed": protocol.EncodeBase64URL(make([]byte, 60))}
}

func linkReply() map[string]any {
	return map[string]any{"mac": protocol.EncodeBase64URL(make([]byte, 32)), "sealed": protocol.EncodeBase64URL(make([]byte, 400))}
}

// The relay carries one message each way for a rid its user opened, and gives each to nobody
// but the side it is for.
func TestLinkRelay(t *testing.T) {
	t.Parallel()
	h := cptest.New(t)
	owner, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	other, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	eng := h.NewEngine("203.0.113.7")
	rid := linkRID()

	if r := eng.Post("/v1/link/hello", linkHello(rid)); r.Error() != "not_found" {
		t.Fatalf("a hello for a rid nobody opened: %d %s", r.Status, r.Error())
	}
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
		t.Fatalf("before the hello: %d", r.Status)
	}
	if r := eng.Post("/v1/link/reply", map[string]any{"rid": rid}); r.Error() != "authorization_pending" {
		t.Fatalf("a poll before the reply: %d %s", r.Status, r.Error())
	}
	if r := owner.Do(http.MethodPost, "/v1/links/"+rid+"/reply", linkReply()); r.Error() != "conflict" {
		t.Fatalf("a reply before any hello: %d %s", r.Status, r.Error())
	}
	hello := linkHello(rid)
	if r := eng.Post("/v1/link/hello", hello); r.Status != http.StatusNoContent {
		t.Fatalf("hello: %d %s", r.Status, r.Body)
	}
	// The first hello stays: whoever comes second with the same rid changes nothing.
	second := linkHello(rid)
	second["mac"] = protocol.EncodeBase64URL(append(make([]byte, 31), 1))
	if r := eng.Post("/v1/link/hello", second); r.Error() != "conflict" {
		t.Fatalf("a second hello: %d %s", r.Status, r.Error())
	}
	if r := other.Do(http.MethodGet, "/v1/links/"+rid, nil); r.Error() != "not_found" {
		t.Fatalf("another user read the hello: %d", r.Status)
	}
	if r := other.Do(http.MethodPost, "/v1/links/"+rid+"/reply", linkReply()); r.Error() != "not_found" {
		t.Fatalf("another user replied: %d", r.Status)
	}
	got := cptest.Body[wire.LinkHelloResponse](t, owner.Do(http.MethodGet, "/v1/links/"+rid, nil), "link.hello.response")
	if got.Keys != hello["keys"] || got.MAC != hello["mac"] || got.Sealed != hello["sealed"] || got.Kind != "machine" {
		t.Fatalf("the hello came back as %+v", got)
	}
	reply := linkReply()
	if r := owner.Do(http.MethodPost, "/v1/links/"+rid+"/reply", reply); r.Status != http.StatusNoContent {
		t.Fatalf("reply: %d %s", r.Status, r.Body)
	}
	if r := owner.Do(http.MethodPost, "/v1/links/"+rid+"/reply", reply); r.Error() != "conflict" {
		t.Fatalf("a second reply: %d %s", r.Status, r.Error())
	}
	back := cptest.Body[wire.LinkReplyResponse](t, eng.Post("/v1/link/reply", map[string]any{"rid": rid}), "link.reply.response")
	if back.MAC != reply["mac"] || back.Sealed != reply["sealed"] {
		t.Fatalf("the reply came back as %+v", back)
	}
	// Given once.
	if r := eng.Post("/v1/link/reply", map[string]any{"rid": rid}); r.Error() != "not_found" {
		t.Fatalf("the reply a second time: %d %s", r.Status, r.Error())
	}
	if r := owner.Do(http.MethodGet, "/v1/links/"+rid, nil); r.Error() != "not_found" {
		t.Fatalf("the rid after its reply was taken: %d", r.Status)
	}
}

func TestLinkRelayBounds(t *testing.T) {
	t.Parallel()
	h := cptest.New(t)
	owner, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	eng := h.NewEngine("203.0.113.8")
	var rids []string
	for i := 0; i < link.MaxOpenPerUser; i++ {
		rids = append(rids, linkRID())
		if r := owner.Do(http.MethodPost, "/v1/links", map[string]any{"rid": rids[i]}); r.Status != http.StatusNoContent {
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
	if r := eng.Post("/v1/link/hello", linkHello(rids[0])); r.Error() != "not_found" {
		t.Fatalf("a hello after ten minutes: %d %s", r.Status, r.Error())
	}
	if r := owner.Do(http.MethodPost, "/v1/links", map[string]any{"rid": linkRID()}); r.Status != http.StatusNoContent {
		t.Fatalf("open after the old ones ran out: %d %s", r.Status, r.Body)
	}
}

func browserHello(rid string) map[string]any {
	h := linkHello(rid)
	h["kind"], h["keys"] = "browser", protocol.EncodeBase64URL(make([]byte, 130))
	return h
}

// A browser being added speaks with its session, and only the account that opened the rid has
// one that counts: the token's secret is still what the two browsers believe, this is what keeps
// everybody else off the meeting point.
func TestLinkRelayBetweenBrowsers(t *testing.T) {
	t.Parallel()
	h := cptest.New(t)
	owner, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	added, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	other, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	eng := h.NewEngine("203.0.113.9")
	rid := linkRID()
	if r := owner.Do(http.MethodPost, "/v1/links", map[string]any{"rid": rid}); r.Status != http.StatusNoContent {
		t.Fatalf("open: %d %s", r.Status, r.Body)
	}
	hello := browserHello(rid)
	// With no session, on the machine's route, a hello of this kind is nobody's.
	if r := eng.Post("/v1/link/hello", hello); r.Error() != "not_found" {
		t.Fatalf("a browser's hello with no session: %d %s", r.Status, r.Error())
	}
	if r := other.Do(http.MethodPost, "/v1/links/"+rid+"/hello", hello); r.Error() != "not_found" {
		t.Fatalf("another account's browser said hello: %d %s", r.Status, r.Error())
	}
	// A machine's hello does not come in by the browsers' route either.
	if r := added.Do(http.MethodPost, "/v1/links/"+rid+"/hello", linkHello(rid)); r.Error() != "not_found" {
		t.Fatalf("a machine's hello on the browsers' route: %d %s", r.Status, r.Error())
	}
	// Nor one that names another rid than the route's.
	if r := added.Do(http.MethodPost, "/v1/links/"+rid+"/hello", browserHello(linkRID())); r.Error() != "not_found" {
		t.Fatalf("a hello for another rid: %d %s", r.Status, r.Error())
	}
	if r := added.Do(http.MethodGet, "/v1/links/"+rid+"/reply", nil); r.Error() != "not_found" {
		t.Fatalf("a reply asked for before any hello: %d %s", r.Status, r.Error())
	}
	if r := added.Do(http.MethodPost, "/v1/links/"+rid+"/hello", hello); r.Status != http.StatusNoContent {
		t.Fatalf("hello: %d %s", r.Status, r.Body)
	}
	if r := added.Do(http.MethodPost, "/v1/links/"+rid+"/hello", hello); r.Error() != "conflict" {
		t.Fatalf("a second hello: %d %s", r.Status, r.Error())
	}
	got := cptest.Body[wire.LinkHelloResponse](t, owner.Do(http.MethodGet, "/v1/links/"+rid, nil), "link.hello.response")
	if got.Kind != "browser" || got.Keys != hello["keys"] {
		t.Fatalf("the hello came back as %+v", got)
	}
	if r := added.Do(http.MethodGet, "/v1/links/"+rid+"/reply", nil); r.Status != http.StatusNoContent {
		t.Fatalf("before the reply: %d", r.Status)
	}
	reply := linkReply()
	if r := owner.Do(http.MethodPost, "/v1/links/"+rid+"/reply", reply); r.Status != http.StatusNoContent {
		t.Fatalf("reply: %d %s", r.Status, r.Body)
	}
	// The reply holds the account's roster and machine keys, sealed: it still goes to nobody
	// who merely knows the rid.
	if r := eng.Post("/v1/link/reply", map[string]any{"rid": rid}); r.Error() != "not_found" {
		t.Fatalf("a browser's reply read with no session: %d %s", r.Status, r.Error())
	}
	if r := other.Do(http.MethodGet, "/v1/links/"+rid+"/reply", nil); r.Error() != "not_found" {
		t.Fatalf("another account read the reply: %d %s", r.Status, r.Error())
	}
	back := cptest.Body[wire.LinkReplyResponse](t, added.Do(http.MethodGet, "/v1/links/"+rid+"/reply", nil), "link.reply.response")
	if back.MAC != reply["mac"] || back.Sealed != reply["sealed"] {
		t.Fatalf("the reply came back as %+v", back)
	}
	if r := added.Do(http.MethodGet, "/v1/links/"+rid+"/reply", nil); r.Error() != "not_found" {
		t.Fatalf("the reply a second time: %d %s", r.Status, r.Error())
	}
}
