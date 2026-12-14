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
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Resources in their own tab, the control plane's side: the mint, the
// exchange and its binding, the signed routes, read tokens, the tab socket,
// endings, re-keys, copy, presence, Stop sharing, caps, the t host's
// routing and the shell's document.

// withOwnTabs turns own tabs on, on a deployment whose frames are
// cross-site with its dashboard (the site check).
func withOwnTabs(s *cptest.Setup) {
	s.Config.OwnTabsEnabled = true
	s.Config.OriginSuffix = cptest.CrossSiteSuffix
}

// tabWorld is appSetup with own tabs on: Alice's machine with terminals
// and apps, sharing (apps too) on, Bob signed in.
func tabWorld(t *testing.T, opts ...func(*cptest.Setup)) *sworld {
	t.Helper()
	return appSetup(t, wire.VersionAppSharing, false, append([]func(*cptest.Setup){withOwnTabs}, opts...)...)
}

// tabKey is one open's key, as the shell makes it.
type tabKey struct {
	priv *ecdsa.PrivateKey
	jwk  map[string]any
	jkt  string
}

func newTabKey(t *testing.T) *tabKey {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pt, err := priv.PublicKey.Bytes()
	if err != nil {
		t.Fatal(err)
	}
	x, y := protocol.EncodeBase64URL(pt[1:33]), protocol.EncodeBase64URL(pt[33:])
	th := sha256.Sum256([]byte(`{"crv":"P-256","kty":"EC","x":"` + x + `","y":"` + y + `"}`))
	return &tabKey{priv: priv, jwk: map[string]any{"kty": "EC", "crv": "P-256", "x": x, "y": y, "ext": true,
		"key_ops": []string{"verify"}}, jkt: protocol.EncodeBase64URL(th[:])}
}

// sign is WebCrypto's ECDSA P-256 SHA-256 signature: r ‖ s, 64 bytes.
func (k *tabKey) sign(t *testing.T, msg string) string {
	t.Helper()
	h := sha256.Sum256([]byte(msg))
	r, s, err := ecdsa.Sign(rand.Reader, k.priv, h[:])
	if err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 64)
	r.FillBytes(b[:32])
	s.FillBytes(b[32:])
	return protocol.EncodeBase64URL(b)
}

// signDER is the same signature in ASN.1 DER, which the CP refuses.
func (k *tabKey) signDER(t *testing.T, msg string) string {
	t.Helper()
	h := sha256.Sum256([]byte(msg))
	der, err := ecdsa.SignASN1(rand.Reader, k.priv, h[:])
	if err != nil {
		t.Fatal(err)
	}
	return protocol.EncodeBase64URL(der)
}

func signed(purpose, origin string, fields ...string) string {
	return "lem-tab/1 " + purpose + "\n" + origin + "\n" + strings.Join(fields, "\n")
}

// open is one minted open: what the browser that started it holds.
type open struct {
	host, code string
	o          []byte
	key        *tabKey
}

func (o *open) origin() string { return "https://" + o.host }

// tabHostFor is the t host of a resource for a viewing user.
func tabHostFor(t *testing.T, userID, machineID, resource string) string {
	t.Helper()
	h, err := protocol.TabHost(cptest.Origin, userID, machineID, resource, cptest.CrossSiteSuffix)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func mintBody(userID, machineID, resource, shareID, copyMode string, o []byte, jkt string) map[string]any {
	jktRaw, _ := protocol.DecodeBase64URL(jkt)
	b := sha256.Sum256(append(append([]byte{}, o...), jktRaw...))
	body := map[string]any{"user_id": userID, "machine_id": machineID, "resource": resource,
		"binding": protocol.EncodeBase64URL(b[:]), "open_id": token.RandomID16()}
	if shareID != "" {
		body["share_id"] = shareID
	}
	if copyMode != "" {
		body["copy"] = copyMode
	}
	return body
}

// tryMint is POST /v1/tabs from b's dashboard, with a fresh open's secret
// and key.
func tryMint(t *testing.T, b *cptest.Browser, userID, machineID, resource, shareID, copyMode string) (*cptest.Response, *open) {
	t.Helper()
	op := &open{o: token.Random(32), key: newTabKey(t)}
	r := b.Do(http.MethodPost, "/v1/tabs", mintBody(userID, machineID, resource, shareID, copyMode, op.o, op.key.jkt))
	if r.Status == http.StatusCreated {
		u, err := url.Parse(cptest.Body[wire.TabCreateResponse](t, r, "tab.create.response").URL)
		if err != nil {
			t.Fatal(err)
		}
		op.host = u.Host
		frag, _ := url.ParseQuery(u.Fragment)
		op.code = frag.Get("c")
	}
	return r, op
}

func mint(t *testing.T, b *cptest.Browser, userID, machineID, resource, shareID, copyMode string) *open {
	t.Helper()
	r, op := tryMint(t, b, userID, machineID, resource, shareID, copyMode)
	if r.Status != http.StatusCreated {
		t.Fatalf("mint: %d %s", r.Status, r.Body)
	}
	return op
}

// tabClient is a tab's shell at its t host: no cookie, its key, its
// address (X-Real-IP, which the harness trusts).
type tabClient struct {
	t     *testing.T
	h     *cptest.Harness
	host  string
	key   *tabKey
	token string
	ip    string
}

func (c *tabClient) origin() string { return "https://" + c.host }

// do sends a request as the shell would: Sec-Fetch-Site same-origin, and
// on a POST its own Origin; hdr overrides (a nil value removes).
func (c *tabClient) do(method, path string, body any, hdr http.Header) *cptest.Response {
	c.t.Helper()
	h := http.Header{"Sec-Fetch-Site": {"same-origin"}, "X-Real-IP": {c.ip}}
	if method != http.MethodGet {
		h.Set("Origin", c.origin())
	}
	if c.token != "" {
		h.Set("Authorization", "LemTab "+c.token)
	}
	for k, v := range hdr {
		if v == nil {
			delete(h, http.CanonicalHeaderKey(k))
			continue
		}
		h[http.CanonicalHeaderKey(k)] = v
	}
	if body == nil && method == http.MethodPost {
		body = []byte{}
	}
	return c.h.Do(cptest.Request{Method: method, Path: path, Body: body, Header: h, Host: c.host})
}

func (c *tabClient) nonce() string {
	c.t.Helper()
	r := c.do(http.MethodPost, "/__lem/tab/nonce", nil, http.Header{"Content-Type": {"application/json"}})
	if r.Status != http.StatusOK {
		c.t.Fatalf("nonce: %d %s", r.Status, r.Body)
	}
	return cptest.Body[wire.TabNonceResponse](c.t, r, "tab.nonce.response").Nonce
}

// exchangeBody is the shell's POST /__lem/tab/session for op, signed by
// key at origin.
func exchangeBody(t *testing.T, op *open, key *tabKey, origin string) map[string]any {
	raw, _ := protocol.DecodeBase64URL(op.code)
	ch := sha256.Sum256(raw)
	return map[string]any{"code": op.code, "o": protocol.EncodeBase64URL(op.o), "jwk": key.jwk,
		"sig": key.sign(t, signed("session", origin, protocol.EncodeBase64URL(ch[:])))}
}

// land is the exchange at the open's own host; it must succeed.
func land(t *testing.T, h *cptest.Harness, op *open) *tabClient {
	t.Helper()
	c := &tabClient{t: t, h: h, host: op.host, key: op.key, ip: "198.51.100.7"}
	r := c.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()), nil)
	if r.Status != http.StatusOK {
		t.Fatalf("exchange: %d %s", r.Status, r.Body)
	}
	tr := cptest.Body[wire.TabTokenResponse](t, r, "tab.token.response")
	if tr.State != wire.TabLive || tr.Token == "" || tr.ExpiresIn != 300 {
		t.Fatalf("exchange answered %+v", tr)
	}
	c.token = tr.Token
	return c
}

// tokenReq is POST /__lem/tab/token signed by c's key.
func (c *tabClient) tokenReq() *cptest.Response {
	c.t.Helper()
	n := c.nonce()
	return c.do(http.MethodPost, "/__lem/tab/token", map[string]string{"nonce": n, "jkt": c.key.jkt,
		"sig": c.key.sign(c.t, signed("token", c.origin(), n))}, nil)
}

func (c *tabClient) state() string {
	c.t.Helper()
	r := c.tokenReq()
	if r.Status != http.StatusOK {
		return fmt.Sprintf("status %d %s", r.Status, r.Error())
	}
	tr := cptest.Body[wire.TabTokenResponse](c.t, r, "tab.token.response")
	if tr.State == wire.TabLive {
		c.token = tr.Token
	}
	return tr.State
}

// connectReq is POST /__lem/tab/connections signed by c's key.
func (c *tabClient) connectReq(transport string) *cptest.Response {
	c.t.Helper()
	n := c.nonce()
	fp := protocol.EncodeBase64URL(token.Random(32))
	return c.do(http.MethodPost, "/__lem/tab/connections", map[string]string{"fp_b": fp, "transport": transport,
		"nonce": n, "jkt": c.key.jkt, "sig": c.key.sign(c.t, signed("connect", c.origin(), n, fp, transport))}, nil)
}

// socket opens the tab's signaling socket and answers its challenge.
func (c *tabClient) socket() *cptest.Socket {
	c.t.Helper()
	s := c.dialSocket(nil)
	ch := cptest.Expect[wire.TabChallenge](c.t, s, wait)
	s.Send(&wire.TabAuth{Envelope: cptest.Env(), JKT: c.key.jkt, Sig: c.key.sign(c.t, signed("socket", c.origin(), ch.Nonce))})
	return s
}

func (c *tabClient) dialSocket(hdr http.Header) *cptest.Socket {
	c.t.Helper()
	h := http.Header{"Origin": {c.origin()}, "Sec-Fetch-Site": {"same-origin"}, "X-Real-IP": {c.ip}}
	for k, v := range hdr {
		h[http.CanonicalHeaderKey(k)] = v
	}
	s, resp, err := c.h.DialHost(c.host, "/__lem/tab/signaling", h)
	if err != nil {
		code := 0
		if resp != nil {
			code = resp.StatusCode
		}
		c.t.Fatalf("dial tab socket: %v (%d)", err, code)
	}
	return s
}

// tabConnect makes and opens a connection through the tab's API and
// socket, and returns it with its permit's jti.
func tabConnect(t *testing.T, w *sworld, c *tabClient, sig *cptest.Socket) (wire.ConnectionCreateResponse, string) {
	t.Helper()
	r := c.connectReq("auto")
	if r.Status != http.StatusCreated {
		t.Fatalf("tab connection: %d %s", r.Status, r.Body)
	}
	cr := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	if req := cptest.Expect[wire.ConnectionRequest](t, w.ctl, wait); req.CID != cr.CID {
		t.Fatalf("connection.request %+v", req)
	}
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionEstablished](t, sig, wait)
	jti, _ := claims(t, cr.Permit)["jti"].(string)
	return cr, jti
}

// revokedPermit waits for policy.revoke naming jti on the engine.
func revokedPermit(t *testing.T, ctl *cptest.Socket, jti string) {
	t.Helper()
	_, permits := revocations(ctl, wait)
	for _, p := range permits {
		if p == jti {
			return
		}
	}
	t.Fatalf("permit %s not revoked (got %v)", jti, permits)
}

func refusals(t *testing.T, w *sworld) []string {
	t.Helper()
	evs, err := w.h.Core.DB.AuditEvents(context.Background(), audit.TabExchangeRefused)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range evs {
		out = append(out, e.Reason)
	}
	return out
}

// ---- off ------------------------------------------------------------

// With the switch off, and on a deployment whose
// frames are same-site with the dashboard even with it on, every new route
// is the uniform not_found, me.response has no own_tab, and a t host
// document gets the refusal page.
func TestTabsOffIsNotFound(t *testing.T) {
	parallel(t)
	for name, opts := range map[string][]func(*cptest.Setup){
		"switch off": nil,
		"same-site":  {func(s *cptest.Setup) { s.Config.OwnTabsEnabled = true }},
	} {
		t.Run(name, func(t *testing.T) {
			w := sharingSetup(t, false, opts...)
			var me map[string]any
			w.alice.Do(http.MethodGet, "/v1/me", nil).JSON(t, &me)
			if _, has := me["own_tab"]; has {
				t.Fatalf("me.response has own_tab: %v", me)
			}
			r, _ := tryMint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
			unknown := w.alice.Do(http.MethodPost, "/v1/nothing-here", map[string]string{})
			if r.Error() != "not_found" || !same(r, unknown) {
				t.Fatalf("POST /v1/tabs %d %s", r.Status, r.Body)
			}
			for _, p := range []string{"/v1/tabs/copy", "/v1/tabs/resolve/t" + strings.Repeat("a", 20)} {
				m := http.MethodPost
				if strings.Contains(p, "resolve") {
					m = http.MethodGet
				}
				if r := w.alice.Do(m, p, map[string]string{}); r.Error() != "not_found" {
					t.Fatalf("%s %d", p, r.Status)
				}
			}
			host, err := protocol.TabHost(cptest.Origin, w.aliceID, w.m.ID, trm, cptest.Suffix)
			if err != nil {
				t.Fatal(err)
			}
			c := &tabClient{t: t, h: w.h, host: host, key: newTabKey(t), ip: "198.51.100.7"}
			for _, p := range []string{"/__lem/tab/nonce", "/__lem/tab/session", "/__lem/tab/token"} {
				r := c.do(http.MethodPost, p, map[string]string{}, nil)
				if r.Error() != "not_found" || r.Header.Get("Cache-Control") != "no-store" {
					t.Fatalf("%s %d %s", p, r.Status, r.Body)
				}
			}
			doc := c.do(http.MethodGet, "/", nil, http.Header{"Sec-Fetch-Dest": {"document"},
				"Sec-Fetch-Mode": {"navigate"}, "Sec-Fetch-Site": {"none"}})
			if doc.Status != http.StatusForbidden || !strings.Contains(string(doc.Body), "only works inside") {
				t.Fatalf("t host document %d %s", doc.Status, doc.Body)
			}
		})
	}
	// On, cross-site: me says so.
	w := tabWorld(t)
	var me map[string]any
	w.alice.Do(http.MethodGet, "/v1/me", nil).JSON(t, &me)
	if me["own_tab"] != true {
		t.Fatalf("own tabs on: me %v", me)
	}
}

// ---- the mint ------------------------------------------------

// POST /v1/tabs authorises as POST
// /v1/connections and answers only the land URL it builds.
func TestTabMint(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	op := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "allow")
	want := tabHostFor(t, w.aliceID, w.m.ID, trm)
	if op.host != want || len(op.code) != 43 {
		t.Fatalf("minted %+v, want host %s", op, want)
	}
	r, _ := tryMint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	u := cptest.Body[wire.TabCreateResponse](t, r, "tab.create.response").URL
	if !strings.HasPrefix(u, "https://"+want+"/__lem/tab/land#i=") || !strings.Contains(u, "&c=") {
		t.Fatalf("url %q", u)
	}
	body := mintBody(w.aliceID, w.m.ID, trm, "", "", token.Random(32), newTabKey(t).jkt)
	refused := map[string]struct {
		hdr  http.Header
		body map[string]any
		b    *cptest.Browser
		want string
	}{
		"no Origin":         {hdr: http.Header{}, want: "forbidden_origin"},
		"foreign Origin":    {hdr: http.Header{"Origin": {"https://evil.test"}}, want: "forbidden_origin"},
		"t host Origin":     {hdr: http.Header{"Origin": {"https://" + want}}, want: "forbidden_origin"},
		"cross-site":        {hdr: http.Header{"Origin": {cptest.Origin}, "Sec-Fetch-Site": {"cross-site"}}, want: "forbidden_origin"},
		"same-site":         {hdr: http.Header{"Origin": {cptest.Origin}, "Sec-Fetch-Site": {"same-site"}}, want: "forbidden_origin"},
		"another Lem-User":  {hdr: http.Header{"Origin": {cptest.Origin}, cptest.UserHeader: {w.bobID}}, want: "user_mismatch"},
		"another's machine": {b: w.bob, body: mintBody(w.bobID, w.m.ID, trm, "", "", token.Random(32), newTabKey(t).jkt), want: "not_found"},
		"no such resource":  {body: mintBody(w.aliceID, w.m.ID, trm3[:len(trm3)-1]+"X", "", "", token.Random(32), newTabKey(t).jkt), want: "not_found"},
		"no binding":        {body: without(body, "binding"), want: "bad_request"},
		"no open id":        {body: without(body, "open_id"), want: "bad_request"},
		"a url member":      {body: with(body, "url", "https://evil.test/"), want: "bad_request"},
		"a host member":     {body: with(body, "host", "evil.test"), want: "bad_request"},
		"a path member":     {body: with(body, "path", "/x"), want: "bad_request"},
		"copy on":           {body: with(body, "copy", "on"), want: "bad_request"},
		"share of no one":   {body: with(body, "share_id", noShare), want: "not_found"},
	}
	for name, tc := range refused {
		b := w.alice
		if tc.b != nil {
			b = tc.b
		}
		bd := tc.body
		if bd == nil {
			bd = body
		}
		var r *cptest.Response
		if tc.hdr != nil {
			r = b.DoHeader(http.MethodPost, "/v1/tabs", bd, tc.hdr)
		} else {
			r = b.Do(http.MethodPost, "/v1/tabs", bd)
		}
		if r.Error() != tc.want {
			t.Errorf("%s: %d %s, want %s", name, r.Status, r.Body, tc.want)
		}
	}
	// An ended share, and an app share where apps cannot be shared.
	s := w.share(trm2, "terminal.viewer")
	mint(t, w.bob, w.bobID, w.m.ID, trm2, s.ID, "")
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke %d %s", r.Status, r.Body)
	}
	if r, _ := tryMint(t, w.bob, w.bobID, w.m.ID, trm2, s.ID, ""); r.Error() != "not_found" {
		t.Fatalf("an ended share minted: %d", r.Status)
	}
	// Signed out: no code.
	signedOut := w.h.NewBrowser()
	signedOut.As = w.aliceID
	if r, _ := tryMint(t, signedOut, w.aliceID, w.m.ID, trm, "", ""); r.Error() != "unauthenticated" {
		t.Fatalf("signed out %d", r.Status)
	}
	// GET never mints.
	if r := w.alice.Do(http.MethodGet, "/v1/tabs", nil); r.Error() != "not_found" {
		t.Fatalf("GET /v1/tabs %d", r.Status)
	}
}

// Where apps cannot be shared (frames same-site), own tabs
// are off altogether, an owner's app included.
func TestTabMintSameSiteApp(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionAppSharing, true, func(s *cptest.Setup) { s.Config.OwnTabsEnabled = true })
	if r, _ := tryMint(t, w.alice, w.aliceID, w.m.ID, app1, "", ""); r.Error() != "not_found" {
		t.Fatalf("same-site mint %d", r.Status)
	}
}

func without(m map[string]any, k string) map[string]any {
	out := map[string]any{}
	for a, b := range m {
		if a != k {
			out[a] = b
		}
	}
	return out
}

func with(m map[string]any, k string, v any) map[string]any {
	out := without(m, k)
	out[k] = v
	return out
}

// At most 20 codes per user remembered at once,
// spent and expired ones included; past it 429 for that user only. A user
// who burns each code as it is minted is held to the same 20, so no one
// user can fill the global bound and lock every other user out.
func TestTabCodesPerUser(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	for i := 0; i < live.TabCodesPerUser; i++ {
		op := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
		burn := &tabClient{t: t, h: w.h, host: op.host, key: op.key, ip: "198.51.100.7"}
		if r := burn.do(http.MethodPost, "/__lem/tab/session", map[string]string{"code": op.code}, nil); r.Error() != "not_found" {
			t.Fatalf("burn %d", r.Status)
		}
	}
	if r, _ := tryMint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""); r.Error() != "rate_limited" {
		t.Fatalf("a 21st code after 20 burnt: %d %s", r.Status, r.Body)
	}
	s := w.share(trm2, "terminal.viewer")
	mint(t, w.bob, w.bobID, w.m.ID, trm2, s.ID, "") // another user is not held up
	w.h.Clock.Advance(live.TabCodeTTL + time.Second)
	if r, _ := tryMint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""); r.Error() != "rate_limited" {
		t.Fatalf("expired codes still remembered stopped counting: %d", r.Status)
	}
	w.h.Clock.Advance(time.Minute)
	mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "") // forgotten codes no longer count
}

// ---- the exchange --------------------------------------

// Every refusal is the uniform
// not_found, spends the code, and is audited with its reason; a burn of a
// code that never existed answers the same and audits nothing.
func TestTabExchangeRefusals(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	type attempt struct {
		name   string
		reason string
		run    func(op *open) *cptest.Response
	}
	client := func(op *open, host string) *tabClient {
		return &tabClient{t: t, h: w.h, host: host, key: op.key, ip: "198.51.100.7"}
	}
	otherHost := tabHostFor(t, w.aliceID, w.m.ID, trm2)
	appHost := "a" + tabHostFor(t, w.aliceID, w.m.ID, trm)[1:]
	for _, a := range []attempt{
		{"another t host", "binding", func(op *open) *cptest.Response {
			c := client(op, otherHost)
			return c.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, c.origin()), nil)
		}},
		{"Origin of the r host", "binding", func(op *open) *cptest.Response {
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()),
				http.Header{"Origin": {"https://r" + op.host[1:]}})
		}},
		{"Origin of the a host", "binding", func(op *open) *cptest.Response {
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()),
				http.Header{"Origin": {"https://" + appHost}})
		}},
		{"no Origin", "binding", func(op *open) *cptest.Response {
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()),
				http.Header{"Origin": nil})
		}},
		{"Sec-Fetch-Site same-site", "binding", func(op *open) *cptest.Response {
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()),
				http.Header{"Sec-Fetch-Site": {"same-site"}})
		}},
		{"a wrong o", "binding", func(op *open) *cptest.Response {
			b := exchangeBody(t, op, op.key, op.origin())
			b["o"] = protocol.EncodeBase64URL(token.Random(32))
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", b, nil)
		}},
		{"another key's jwk", "binding", func(op *open) *cptest.Response {
			other := newTabKey(t)
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, other, op.origin()), nil)
		}},
		{"a signature by another key", "signature", func(op *open) *cptest.Response {
			b := exchangeBody(t, op, newTabKey(t), op.origin())
			b["jwk"] = op.key.jwk
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", b, nil)
		}},
		{"a signature over another code", "signature", func(op *open) *cptest.Response {
			b := exchangeBody(t, op, op.key, op.origin())
			ch := sha256.Sum256(token.Random(32))
			b["sig"] = op.key.sign(t, signed("session", op.origin(), protocol.EncodeBase64URL(ch[:])))
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", b, nil)
		}},
		{"a signature for another purpose", "signature", func(op *open) *cptest.Response {
			b := exchangeBody(t, op, op.key, op.origin())
			raw, _ := protocol.DecodeBase64URL(op.code)
			ch := sha256.Sum256(raw)
			b["sig"] = op.key.sign(t, signed("token", op.origin(), protocol.EncodeBase64URL(ch[:])))
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", b, nil)
		}},
		{"a DER signature", "signature", func(op *open) *cptest.Response {
			b := exchangeBody(t, op, op.key, op.origin())
			raw, _ := protocol.DecodeBase64URL(op.code)
			ch := sha256.Sum256(raw)
			b["sig"] = op.key.signDER(t, signed("session", op.origin(), protocol.EncodeBase64URL(ch[:])))
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", b, nil)
		}},
		{"a P-384 jwk", "signature", func(op *open) *cptest.Response {
			b := exchangeBody(t, op, op.key, op.origin())
			b["jwk"] = with(op.key.jwk, "crv", "P-384")
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", b, nil)
		}},
		{"an off-curve point", "signature", func(op *open) *cptest.Response {
			b := exchangeBody(t, op, op.key, op.origin())
			y, _ := protocol.DecodeBase64URL(op.key.jwk["y"].(string))
			y[31] ^= 1
			b["jwk"] = with(op.key.jwk, "y", protocol.EncodeBase64URL(y))
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", b, nil)
		}},
		{"a private member", "signature", func(op *open) *cptest.Response {
			b := exchangeBody(t, op, op.key, op.origin())
			b["jwk"] = with(op.key.jwk, "d", protocol.EncodeBase64URL(token.Random(32)))
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", b, nil)
		}},
		{"the code alone", "no_record", func(op *open) *cptest.Response {
			return client(op, op.host).do(http.MethodPost, "/__lem/tab/session", map[string]string{"code": op.code}, nil)
		}},
	} {
		op := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
		before := len(refusals(t, w))
		if r := a.run(op); r.Error() != "not_found" {
			t.Errorf("%s: %d %s", a.name, r.Status, r.Body)
			continue
		}
		got := refusals(t, w)
		if len(got) != before+1 || got[len(got)-1] != a.reason {
			t.Errorf("%s: refusals %v, want %s", a.name, got[before:], a.reason)
		}
		// Spent: the right request now fails too.
		c := client(op, op.host)
		if r := c.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()), nil); r.Error() != "not_found" {
			t.Errorf("%s: the code was not spent (%d)", a.name, r.Status)
		}
		if got := refusals(t, w); got[len(got)-1] != "spent" {
			t.Errorf("%s: then %v, want spent", a.name, got[len(got)-1])
		}
	}

	// The code twice: spent.
	op := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	land(t, w.h, op)
	c := &tabClient{t: t, h: w.h, host: op.host, key: op.key, ip: "198.51.100.7"}
	if r := c.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()), nil); r.Error() != "not_found" {
		t.Fatalf("a code exchanged twice: %d", r.Status)
	}
	// After 61 s: expired.
	op = mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	w.h.Clock.Advance(61 * time.Second)
	c = &tabClient{t: t, h: w.h, host: op.host, key: op.key, ip: "198.51.100.7"}
	if r := c.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()), nil); r.Error() != "not_found" {
		t.Fatalf("an expired code: %d", r.Status)
	}
	if got := refusals(t, w); got[len(got)-1] != "expired" {
		t.Fatalf("expired: %v", got)
	}
	// A code that never existed, alone: the same answer, no audit row.
	n := len(refusals(t, w))
	r := c.do(http.MethodPost, "/__lem/tab/session", map[string]string{"code": protocol.EncodeBase64URL(token.Random(32))}, nil)
	if r.Error() != "not_found" || len(refusals(t, w)) != n {
		t.Fatalf("an unknown code: %d, audits %d → %d", r.Status, n, len(refusals(t, w)))
	}
	// After the parent signed out: access.
	op = mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	if r := w.alice.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout %d", r.Status)
	}
	c = &tabClient{t: t, h: w.h, host: op.host, key: op.key, ip: "198.51.100.7"}
	if r := c.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()), nil); r.Error() != "not_found" {
		t.Fatalf("after sign-out: %d", r.Status)
	}
	if got := refusals(t, w); got[len(got)-1] != "access" {
		t.Fatalf("after sign-out: %v", got)
	}
}

// A code minted by one user, with that user's
// own o and key, does nothing in another's browser: that browser holds no
// record of it and burns it; the minter's own exchange of it then fails.
// A code is bound to its minter's sign-in, not to whoever exchanges it.
func TestTabCodeOfAnotherBrowser(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	mallory := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	// The victim's shell has no record of Mallory's open: it burns the
	// code, before anything else.
	victim := &tabClient{t: t, h: w.h, host: mallory.host, key: newTabKey(t), ip: "203.0.113.9"}
	if r := victim.do(http.MethodPost, "/__lem/tab/session", map[string]string{"code": mallory.code}, nil); r.Error() != "not_found" {
		t.Fatalf("burn %d", r.Status)
	}
	m := &tabClient{t: t, h: w.h, host: mallory.host, key: mallory.key, ip: "198.51.100.7"}
	if r := m.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, mallory, mallory.key, mallory.origin()), nil); r.Error() != "not_found" {
		t.Fatalf("the burnt code was exchanged: %d", r.Status)
	}
	// And a victim that tries it with its own key and a guessed o: binding.
	op := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	stolen := &open{host: op.host, code: op.code, o: token.Random(32), key: newTabKey(t)}
	if r := victim.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, stolen, stolen.key, stolen.origin()), nil); r.Error() != "not_found" {
		t.Fatalf("a code exchanged without its open's secret and key: %d", r.Status)
	}
}

// One tab.opened per exchange, naming no secret; no audit
// row holds a code, o, binding, key or token.
func TestTabAuditHoldsNoSecret(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	op := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	c := land(t, w.h, op)
	evs, err := w.h.Core.DB.AuditEvents(context.Background(), audit.TabOpened)
	if err != nil || len(evs) != 1 {
		t.Fatalf("tab.opened %d %v", len(evs), err)
	}
	if e := evs[0]; e.ActorID != w.aliceID || e.MachineID != w.m.ID || e.ResourceID != trm || e.SessionSID == "" {
		t.Fatalf("tab.opened %+v", e)
	}
	all, err := w.h.Core.DB.AuditEvents(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(all)
	raw, _ := protocol.DecodeBase64URL(op.code)
	ch := sha256.Sum256(raw)
	jktRaw, _ := protocol.DecodeBase64URL(op.key.jkt)
	bind := sha256.Sum256(append(append([]byte{}, op.o...), jktRaw...))
	for name, secret := range map[string]string{"code": op.code, "code hash": protocol.EncodeBase64URL(ch[:]),
		"o": protocol.EncodeBase64URL(op.o), "binding": protocol.EncodeBase64URL(bind[:]), "jkt": op.key.jkt,
		"token": c.token, "x": op.key.jwk["x"].(string)} {
		if strings.Contains(string(b), secret) {
			t.Errorf("the audit log holds the %s", name)
		}
	}
}

// ---- signed routes, tokens, the socket -------------------------------

// Power needs a fresh signature by the current key over a
// nonce of this host, for this purpose; a read token reads only.
func TestTabSignedRoutes(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	other := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm2, "", ""))
	fp := protocol.EncodeBase64URL(token.Random(32))
	post := func(c *tabClient, path string, body map[string]string) *cptest.Response {
		return c.do(http.MethodPost, path, body, nil)
	}
	conn := func(n, sig string) map[string]string {
		return map[string]string{"fp_b": fp, "transport": "auto", "nonce": n, "jkt": c.key.jkt, "sig": sig}
	}
	for name, tc := range map[string]struct {
		body func() map[string]string
		to   *tabClient
		path string
		want string
	}{
		"a token signature for connect": {body: func() map[string]string {
			n := c.nonce()
			return conn(n, c.key.sign(t, signed("token", c.origin(), n)))
		}, want: "not_found"},
		"another fp_b": {body: func() map[string]string {
			n := c.nonce()
			return conn(n, c.key.sign(t, signed("connect", c.origin(), n, protocol.EncodeBase64URL(token.Random(32)), "auto")))
		}, want: "not_found"},
		"another transport": {body: func() map[string]string {
			n := c.nonce()
			return conn(n, c.key.sign(t, signed("connect", c.origin(), n, fp, "relay")))
		}, want: "not_found"},
		"signed for another host": {body: func() map[string]string {
			n := c.nonce()
			return conn(n, c.key.sign(t, signed("connect", other.origin(), n, fp, "auto")))
		}, want: "not_found"},
		"a nonce of another host": {body: func() map[string]string {
			n := other.nonce()
			return conn(n, c.key.sign(t, signed("connect", c.origin(), n, fp, "auto")))
		}, want: "conflict"},
		"a forged nonce": {body: func() map[string]string {
			nb, _ := protocol.DecodeBase64URL(c.nonce())
			nb[30] ^= 1
			n := protocol.EncodeBase64URL(nb)
			return conn(n, c.key.sign(t, signed("connect", c.origin(), n, fp, "auto")))
		}, want: "conflict"},
		"a DER signature": {body: func() map[string]string {
			n := c.nonce()
			return conn(n, c.key.signDER(t, signed("connect", c.origin(), n, fp, "auto")))
		}, want: "not_found"},
		"a key of another tab session": {to: other, body: func() map[string]string {
			n := other.nonce()
			return map[string]string{"fp_b": fp, "transport": "auto", "nonce": n, "jkt": c.key.jkt,
				"sig": c.key.sign(t, signed("connect", other.origin(), n, fp, "auto"))}
		}, want: "not_found"},
		"a never-known key": {body: func() map[string]string {
			k := newTabKey(t)
			n := c.nonce()
			return map[string]string{"fp_b": fp, "transport": "auto", "nonce": n, "jkt": k.jkt,
				"sig": k.sign(t, signed("connect", c.origin(), n, fp, "auto"))}
		}, want: "not_found"},
		"an LF in fp_b": {body: func() map[string]string {
			n := c.nonce()
			return conn(n, c.key.sign(t, signed("connect", c.origin(), n, fp, "auto")))
		}, want: "bad_request"},
	} {
		to := c
		if tc.to != nil {
			to = tc.to
		}
		b := tc.body()
		if name == "an LF in fp_b" {
			b["fp_b"] = fp[:20] + "\n" + fp[21:]
		}
		if r := post(to, "/__lem/tab/connections", b); r.Error() != tc.want {
			t.Errorf("%s: %d %s, want %s", name, r.Status, r.Body, tc.want)
		}
	}
	// A reused nonce, and one whose first attempt failed its signature.
	n := c.nonce()
	good := conn(n, c.key.sign(t, signed("connect", c.origin(), n, fp, "auto")))
	bad := conn(n, newTabKey(t).sign(t, signed("connect", c.origin(), n, fp, "auto")))
	if r := post(c, "/__lem/tab/connections", bad); r.Error() != "not_found" {
		t.Fatalf("bad signature %d", r.Status)
	}
	if r := post(c, "/__lem/tab/connections", good); r.Error() != "conflict" {
		t.Fatalf("a nonce whose first attempt failed was taken: %d", r.Status)
	}
	n = c.nonce()
	if r := post(c, "/__lem/tab/connections", conn(n, c.key.sign(t, signed("connect", c.origin(), n, fp, "auto")))); r.Status != http.StatusCreated {
		t.Fatalf("connect %d %s", r.Status, r.Body)
	}
	if r := post(c, "/__lem/tab/connections", conn(n, c.key.sign(t, signed("connect", c.origin(), n, fp, "auto")))); r.Error() != "conflict" {
		t.Fatalf("a nonce used twice: %d", r.Status)
	}
	// A 61 s old nonce.
	n = c.nonce()
	w.h.Clock.Advance(61 * time.Second)
	if r := post(c, "/__lem/tab/connections", conn(n, c.key.sign(t, signed("connect", c.origin(), n, fp, "auto")))); r.Error() != "conflict" {
		t.Fatalf("an expired nonce: %d", r.Status)
	}
	// A read token is no signature: a write with it alone gets nothing.
	if r := post(c, "/__lem/tab/connections", map[string]string{"fp_b": fp, "transport": "auto"}); r.Error() != "bad_request" {
		t.Fatalf("a token-only write: %d", r.Status)
	}
	// The reads: no token, another host's, an expired one.
	if r := c.do(http.MethodGet, "/__lem/tab/me", nil, http.Header{"Authorization": nil}); r.Error() != "unauthenticated" {
		t.Fatalf("me without a token: %d", r.Status)
	}
	stolen := &tabClient{t: t, h: w.h, host: c.host, key: c.key, ip: c.ip, token: other.token}
	if r := stolen.do(http.MethodGet, "/__lem/tab/me", nil, nil); r.Error() != "unauthenticated" {
		t.Fatalf("another host's token: %d", r.Status)
	}
	if r := c.do(http.MethodGet, "/__lem/tab/presence", nil, nil); r.Status != http.StatusOK {
		t.Fatalf("presence %d %s", r.Status, r.Body)
	}
	w.h.Clock.Advance(live.TabTokenTTL)
	if r := c.do(http.MethodGet, "/__lem/tab/presence", nil, nil); r.Error() != "unauthenticated" {
		t.Fatalf("an expired token: %d", r.Status)
	}
	// Every answer carries the API headers and no CORS or cookie.
	r := c.do(http.MethodPost, "/__lem/tab/nonce", nil, http.Header{"Content-Type": {"application/json"},
		"Origin": {c.origin()}})
	for k, v := range map[string]string{"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
		"Cross-Origin-Resource-Policy": "same-origin", "Referrer-Policy": "no-referrer"} {
		if r.Header.Get(k) != v {
			t.Errorf("%s %q", k, r.Header.Get(k))
		}
	}
	for _, k := range []string{"Access-Control-Allow-Origin", "Set-Cookie"} {
		if r.Header.Get(k) != "" {
			t.Errorf("%s sent", k)
		}
	}
}

// Every t host route refuses Sec-Fetch-Site other than
// same-origin (absent included) and, on a POST, an Origin other than its
// own.
func TestTabFetchChecks(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	for name, hdr := range map[string]http.Header{
		"no Sec-Fetch-Site":  {"Sec-Fetch-Site": nil},
		"same-site":          {"Sec-Fetch-Site": {"same-site"}},
		"cross-site":         {"Sec-Fetch-Site": {"cross-site"}},
		"none":               {"Sec-Fetch-Site": {"none"}},
		"no Origin":          {"Origin": nil},
		"the a host Origin":  {"Origin": {"https://a" + c.host[1:]}},
		"the dashboard":      {"Origin": {cptest.Origin}},
		"two Origins":        {"Origin": {c.origin(), c.origin()}},
		"a port on Origin":   {"Origin": {c.origin() + ":443"}},
		"an upper-case host": {"Origin": {"https://" + strings.ToUpper(c.host)}},
	} {
		r := c.do(http.MethodPost, "/__lem/tab/nonce", nil, mergeHdr(hdr, http.Header{"Content-Type": {"application/json"}}))
		if r.Error() != "forbidden_origin" {
			t.Errorf("nonce with %s: %d", name, r.Status)
		}
		if !strings.Contains(name, "Origin") && name != "the dashboard" && name != "two Origins" &&
			!strings.Contains(name, "host") {
			if r := c.do(http.MethodGet, "/__lem/tab/me", nil, hdr); r.Error() != "forbidden_origin" {
				t.Errorf("me with %s: %d", name, r.Status)
			}
		}
	}
	// The socket's upgrade, from another origin: 403 before any upgrade.
	_, resp, err := w.h.DialHost(c.host, "/__lem/tab/signaling", http.Header{"Origin": {"https://evil.test"},
		"Sec-Fetch-Site": {"same-origin"}})
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("a foreign upgrade: %v %v", err, resp)
	}
}

func mergeHdr(a, b http.Header) http.Header {
	out := http.Header{}
	for k, v := range b {
		out[k] = v
	}
	for k, v := range a {
		out[http.CanonicalHeaderKey(k)] = v
	}
	return out
}

// No cookie is a credential on a t host: a live
// dashboard session's cookie gives nothing there, and nothing sets one.
func TestTabNoCookie(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	c.token = ""
	r := w.h.Do(cptest.Request{Method: http.MethodGet, Path: "/__lem/tab/me", Host: c.host, Cookies: w.alice.Jar,
		Header: http.Header{"Sec-Fetch-Site": {"same-origin"}}})
	if r.Error() != "unauthenticated" {
		t.Fatalf("a dashboard cookie read on a t host: %d %s", r.Status, r.Body)
	}
	for _, p := range []string{"/", "/__lem/tab/nonce"} {
		m := http.MethodGet
		hdr := http.Header{"Sec-Fetch-Dest": {"document"}, "Sec-Fetch-Mode": {"navigate"}}
		if p != "/" {
			m, hdr = http.MethodPost, nil
		}
		r := c.do(m, p, nil, mergeHdr(hdr, http.Header{"Cookie": {"__Host-lem_tab=x; lem_session=y"}}))
		if r.Header.Get("Set-Cookie") != "" {
			t.Errorf("%s sets a cookie", p)
		}
	}
}

// The socket hears nothing but its challenge until a valid
// tab.auth; none within 5 s, a nonce of the nonce route or of another
// socket, or another key's signature closes it 4002.
func TestTabSocketAuth(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	for name, sig := range map[string]func(s *cptest.Socket, ch *wire.TabChallenge) string{
		"a nonce of the nonce route": func(*cptest.Socket, *wire.TabChallenge) string {
			return c.key.sign(t, signed("socket", c.origin(), c.nonce()))
		},
		"another socket's nonce": func(*cptest.Socket, *wire.TabChallenge) string {
			s2 := c.dialSocket(nil)
			defer s2.Close()
			ch2 := cptest.Expect[wire.TabChallenge](t, s2, wait)
			return c.key.sign(t, signed("socket", c.origin(), ch2.Nonce))
		},
		"another key": func(_ *cptest.Socket, ch *wire.TabChallenge) string {
			return newTabKey(t).sign(t, signed("socket", c.origin(), ch.Nonce))
		},
		"another purpose": func(_ *cptest.Socket, ch *wire.TabChallenge) string {
			return c.key.sign(t, signed("token", c.origin(), ch.Nonce))
		},
		"DER": func(_ *cptest.Socket, ch *wire.TabChallenge) string {
			return c.key.signDER(t, signed("socket", c.origin(), ch.Nonce))
		},
	} {
		s := c.dialSocket(nil)
		ch := cptest.Expect[wire.TabChallenge](t, s, wait)
		s.Send(&wire.TabAuth{Envelope: cptest.Env(), JKT: c.key.jkt, Sig: sig(s, ch)})
		if code := s.CloseCode(wait); code != wire.SignalingProtocol {
			t.Errorf("tab.auth with %s: close %d", name, code)
		}
	}
	// Silence: 4002 after 5 s, and nothing but the challenge was sent.
	s := c.dialSocket(nil)
	cptest.Expect[wire.TabChallenge](t, s, wait)
	if code := s.CloseCode(live.TabSocketAuth + 2*time.Second); code != wire.SignalingProtocol {
		t.Fatalf("a silent socket: close %d", code)
	}
	if v := s.Recv(10 * time.Millisecond); v != nil {
		t.Fatalf("a silent socket heard %T", v)
	}
	// A dashboard message before tab.auth: closed too.
	s = c.dialSocket(nil)
	cptest.Expect[wire.TabChallenge](t, s, wait)
	s.Send(&wire.Heartbeat{Envelope: cptest.Env()})
	if code := s.CloseCode(wait); code != wire.SignalingProtocol {
		t.Fatalf("a heartbeat for tab.auth: close %d", code)
	}
}

// A tab connection opens only on its tab session's
// socket under its key, never on the dashboard's, nor the reverse; and its
// lease ends with the tab socket that opened it.
func TestTabConnectionsStayInTheirTab(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	other := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm2, "", ""))
	ts := c.socket()
	osock := other.socket()
	ds := w.alice.Signal()
	// A tab connection: the dashboard's socket and another tab's refuse it.
	r := c.connectReq("auto")
	if r.Status != http.StatusCreated {
		t.Fatalf("tab connection: %d %s", r.Status, r.Body)
	}
	cr := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
	for name, s := range map[string]*cptest.Socket{"the dashboard": ds, "another tab": osock} {
		s.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
		if e := cptest.Expect[wire.BrowserConnectionError](t, s, wait); e.CID != cr.CID || e.Code != "rejected" {
			t.Fatalf("%s opened a tab's connection: %+v", name, e)
		}
	}
	// The dashboard's connection: the tab socket refuses it.
	dr := w.alice.Connections(w.m.ID, trm, "auto")
	dcr := cptest.Body[wire.ConnectionCreateResponse](t, dr, "connection.create.response")
	ts.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: dcr.CID})
	if e := cptest.Expect[wire.BrowserConnectionError](t, ts, wait); e.CID != dcr.CID {
		t.Fatalf("a tab socket opened the dashboard's connection: %+v", e)
	}
	// Opened on its own socket, the connection is extended; once the tab's
	// socket closes it no longer is, and its record goes.
	tabConnect(t, w, c, ts)
	before := w.h.Core.Hub.Counts().Connections
	ts.Close()
	eventually(t, "the tab connection forgotten", func() bool {
		return w.h.Core.Hub.Counts().Connections < before
	})
}

// ---- endings --------------------------------------------------------

// Sign-out ends the tab session in the revoking
// transaction: its token route says signed_out (never expired, even past
// the expiry), its socket closes 4001 and its connection is revoked.
func TestTabEndsWithSignOut(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	s := c.socket()
	_, jti := tabConnect(t, w, c, s)
	if r := w.alice.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout %d", r.Status)
	}
	// Recorded by the revoking transaction itself, not computed later.
	if st, _, err := w.h.Core.DB.TabByKey(context.Background(), c.host, c.key.jkt); err != nil ||
		st.EndedAt == nil || st.EndReason != wire.TabSignedOut {
		t.Fatalf("the row after sign-out %+v %v", st.TabSession, err)
	}
	revokedPermit(t, w.ctl, jti)
	if code := s.CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Fatalf("tab socket close %d", code)
	}
	if r := c.do(http.MethodGet, "/__lem/tab/me", nil, nil); r.Error() != "unauthenticated" {
		t.Fatalf("the read token outlived sign-out: %d", r.Status)
	}
	if st := c.state(); st != wire.TabSignedOut {
		t.Fatalf("state %q", st)
	}
	w.h.Clock.Advance(w.h.Core.Config.SessionAbsolute + time.Second)
	if st := c.state(); st != wire.TabSignedOut {
		t.Fatalf("a signed-out parent later answered %q", st)
	}
	// Powerless: no connection.
	if r := c.connectReq("auto"); r.Error() != "not_found" {
		t.Fatalf("a connection after sign-out: %d", r.Status)
	}
}

// An expired parent is seen at the call, before the
// sweep, as expired; after the sweep it is recorded expired.
func TestTabEndsWithExpiry(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	w.h.Clock.Advance(w.h.Core.Config.SessionIdle + time.Second)
	if st := c.state(); st != wire.TabExpired {
		t.Fatalf("before the sweep %q", st)
	}
	if _, err := w.h.Core.Auth.SweepSessions(context.Background()); err != nil {
		t.Fatal(err)
	}
	if st := c.state(); st != wire.TabExpired {
		t.Fatalf("after the sweep %q", st)
	}
}

// Using a tab keeps its parent session no longer alive: a tab used every
// day ends with its parent's idle expiry, counted from the parent's own
// last use.
func TestTabUseDoesNotExtendTheParentSession(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	idle := w.alice.Principal().Session.IdleExpiresAt
	for w.h.Clock.Now().Add(24 * time.Hour).Before(idle) {
		w.h.Clock.Advance(24 * time.Hour)
		if st := c.state(); st != wire.TabLive {
			t.Fatalf("the tab at %s, before its parent's idle expiry: %q, want %q", w.h.Clock.Now(), st, wire.TabLive)
		}
	}
	w.h.Clock.Advance(idle.Sub(w.h.Clock.Now()) + time.Second)
	if st := c.state(); st != wire.TabExpired {
		t.Fatalf("the tab, used daily, past its parent's idle expiry: %q, want %q", st, wire.TabExpired)
	}
}

// A guest's tab ends at the share's not_after, seen at the call, before
// any sweep ends the share.
func TestGuestTabEndsAtTheSharesExpiry(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	sv := w.give(w.bob, trm, "terminal.viewer")
	w.snap(item(sv))
	c := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm, sv.ID, ""))
	s, err := w.h.Core.DB.ShareByID(t.Context(), sv.ID)
	if err != nil || s.NotAfter == nil {
		t.Fatalf("the share %+v %v", s, err)
	}
	// Bob keeps his own session in use, so that only the share can end
	// the tab.
	w.h.Clock.Advance(s.NotAfter.Sub(w.h.Clock.Now()) - time.Hour)
	if st, _, _ := w.bob.Me(); st != http.StatusOK {
		t.Fatalf("Bob's session: %d", st)
	}
	if st := c.state(); st != wire.TabLive {
		t.Fatalf("an hour before the share's expiry: %q, want %q", st, wire.TabLive)
	}
	w.h.Clock.Advance(time.Hour)
	if st := c.state(); st != wire.TabShareEnded {
		t.Fatalf("at the share's expiry: %q, want %q", st, wire.TabShareEnded)
	}
}

// The token route answers unknown_key, the
// one answer the shell clears its partition for, only for a key no tab
// session at this host holds. A signature that does not verify under a
// held key (the origin line changed, say) is the uniform not_found, and
// so is every other signed route's unknown key; with the switch off every
// route is not_found (TestTabsOffIsNotFound).
func TestTabUnknownKey(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	other := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm2, "", ""))
	k := newTabKey(t)
	n := c.nonce()
	r := c.do(http.MethodPost, "/__lem/tab/token", map[string]string{"nonce": n, "jkt": k.jkt,
		"sig": k.sign(t, signed("token", c.origin(), n))}, nil)
	if r.Status != http.StatusNotFound || r.Error() != "unknown_key" {
		t.Fatalf("a never-known key: %d %s", r.Status, r.Body)
	}
	// other's key, held at another host only, is unknown at c's.
	n = c.nonce()
	r = c.do(http.MethodPost, "/__lem/tab/token", map[string]string{"nonce": n, "jkt": other.key.jkt,
		"sig": other.key.sign(t, signed("token", c.origin(), n))}, nil)
	if r.Error() != "unknown_key" {
		t.Fatalf("another host's key: %d %s", r.Status, r.Body)
	}
	n = c.nonce()
	r = c.do(http.MethodPost, "/__lem/tab/token", map[string]string{"nonce": n, "jkt": c.key.jkt,
		"sig": c.key.sign(t, signed("token", other.origin(), n))}, nil)
	if r.Error() != "not_found" {
		t.Fatalf("a held key's signature over another origin line: %d %s, want not_found", r.Status, r.Body)
	}
	n = c.nonce()
	r = c.do(http.MethodPost, "/__lem/tab/connections", map[string]string{"fp_b": protocol.EncodeBase64URL(token.Random(32)),
		"transport": "auto", "nonce": n, "jkt": k.jkt, "sig": k.sign(t, signed("connect", c.origin(), n))}, nil)
	if r.Error() != "not_found" {
		t.Fatalf("connections, a never-known key: %d %s", r.Status, r.Body)
	}
	if st := c.state(); st != wire.TabLive {
		t.Fatalf("the held key %q", st)
	}
}

// A later open under the same parent re-keys
// the one tab session: the earlier key gets rekeyed and no power, and
// what it opened (socket, connection, token) ends at once; nothing is
// ever unknown while the row exists.
func TestTabRekey(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	first := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	s1 := first.socket()
	_, jti := tabConnect(t, w, first, s1)
	second := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	if second.host != first.host {
		t.Fatal("two hosts for one resource")
	}
	revokedPermit(t, w.ctl, jti)
	if code := s1.CloseCode(wait); code != wire.SignalingReconnect {
		t.Fatalf("the old key's socket close %d", code)
	}
	if st := first.state(); st != wire.TabRekeyed {
		t.Fatalf("the old key's state %q", st)
	}
	if r := first.do(http.MethodGet, "/__lem/tab/me", nil, nil); r.Error() != "unauthenticated" {
		t.Fatalf("the old key's token still reads: %d", r.Status)
	}
	if r := first.connectReq("auto"); r.Error() != "not_found" {
		t.Fatalf("the old key connected: %d", r.Status)
	}
	s := first.dialSocket(nil)
	ch := cptest.Expect[wire.TabChallenge](t, s, wait)
	s.Send(&wire.TabAuth{Envelope: cptest.Env(), JKT: first.key.jkt, Sig: first.key.sign(t, signed("socket", first.origin(), ch.Nonce))})
	if code := s.CloseCode(wait); code != wire.SignalingReconnect {
		t.Fatalf("the old key's new socket close %d", code)
	}
	// The current key works.
	if st := second.state(); st != wire.TabLive {
		t.Fatalf("current key %q", st)
	}
	tabConnect(t, w, second, second.socket())
	// A new parent session is a new row and needs a new open.
	other := w.h.NewBrowser()
	other.Login("idp", cptest.Alice.Subject)
	third := land(t, w.h, mint(t, other, w.aliceID, w.m.ID, trm, "", ""))
	if st := second.state(); st != wire.TabLive {
		t.Fatalf("another sign-in's open re-keyed this one: %q", st)
	}
	_ = third
}

// A fifth read token replaces the oldest.
func TestTabTokensPerSession(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	first := c.token
	for i := 0; i < live.TabTokensPerSession; i++ {
		if st := c.state(); st != wire.TabLive {
			t.Fatal(st)
		}
	}
	old := &tabClient{t: t, h: w.h, host: c.host, key: c.key, ip: c.ip, token: first}
	if r := old.do(http.MethodGet, "/__lem/tab/me", nil, nil); r.Error() != "unauthenticated" {
		t.Fatalf("a fifth token kept the first: %d", r.Status)
	}
	if r := c.do(http.MethodGet, "/__lem/tab/me", nil, nil); r.Status != http.StatusOK {
		t.Fatalf("the newest token: %d", r.Status)
	}
}

// A tab session holds at most 8 sockets; a ninth closes 4002
// once its tab.auth names the tab session, and the eight keep working.
func TestTabSocketsPerTab(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	var socks []*cptest.Socket
	for i := 0; i < live.TabSocketsPerTab; i++ {
		socks = append(socks, c.socket())
	}
	eventually(t, "eight tab sockets", func() bool { return w.h.Core.Hub.TabSockets() == live.TabSocketsPerTab })
	ninth := c.socket()
	if code := ninth.CloseCode(wait); code != wire.SignalingProtocol {
		t.Fatalf("a ninth tab socket: close %d", code)
	}
	tabConnect(t, w, c, socks[0])
}

// One address that floods the nonce route and fails
// signatures gets 429 for that address only; the tab still works from its
// own address.
func TestTabFloodFromOneAddress(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	flood := &tabClient{t: t, h: w.h, host: c.host, key: newTabKey(t), ip: "203.0.113.66"}
	limited := false
	for i := 0; i < live.TabRequestsPerAddr+5; i++ {
		r := flood.do(http.MethodPost, "/__lem/tab/nonce", nil, http.Header{"Content-Type": {"application/json"}})
		if r.Status == http.StatusTooManyRequests {
			limited = true
			if i < live.TabRequestsPerAddr-2 {
				t.Fatalf("limited after %d", i)
			}
			break
		}
	}
	if !limited {
		t.Fatal("an address's nonce flood was never limited")
	}
	// The same /64 is the same bucket.
	v6a := &tabClient{t: t, h: w.h, host: c.host, key: newTabKey(t), ip: "2001:db8:1:2::1"}
	v6b := &tabClient{t: t, h: w.h, host: c.host, key: newTabKey(t), ip: "2001:db8:1:2::ffff"}
	for i := 0; i < live.TabRequestsPerAddr; i++ {
		v6a.do(http.MethodPost, "/__lem/tab/nonce", nil, http.Header{"Content-Type": {"application/json"}})
	}
	if r := v6b.do(http.MethodPost, "/__lem/tab/nonce", nil, http.Header{"Content-Type": {"application/json"}}); r.Error() != "rate_limited" {
		t.Fatalf("another address of the /64: %d", r.Status)
	}
	// The tab's own address is not held up: nonces, tokens, connections,
	// its socket.
	if st := c.state(); st != wire.TabLive {
		t.Fatalf("the tab's token under a flood: %q", st)
	}
	tabConnect(t, w, c, c.socket())
}

// ---- copy ------------------------------------------------------------

// A guest's tab is stored with copy off whatever the body
// said; /v1/tabs/copy lowers the owner's open tabs and tells their
// sockets, and never raises.
func TestTabCopy(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	s := w.share(trm2, "terminal.typist")
	g := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm2, s.ID, "allow"))
	if me := cptest.Body[wire.TabMeResponse](t, g.do(http.MethodGet, "/__lem/tab/me", nil, nil), "tab.me.response"); me.Copy != "off" {
		t.Fatalf("a guest's tab copy %q", me.Copy)
	}
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "ask"))
	sock := c.socket()
	eventually(t, "the tab socket", func() bool { return w.h.Core.Hub.TabSockets() == 1 })
	me := func() string {
		return cptest.Body[wire.TabMeResponse](t, c.do(http.MethodGet, "/__lem/tab/me", nil, nil), "tab.me.response").Copy
	}
	if got := me(); got != "ask" {
		t.Fatalf("owner copy %q", got)
	}
	copyReq := func(mode string) *cptest.Response {
		return w.alice.Do(http.MethodPost, "/v1/tabs/copy", map[string]string{"machine_id": w.m.ID, "copy": mode})
	}
	if r := copyReq("allow"); r.Error() != "bad_request" {
		t.Fatalf("copy allow %d", r.Status)
	}
	if r := copyReq("ask"); r.Status != http.StatusNoContent {
		t.Fatalf("copy ask %d", r.Status)
	}
	sock.Quiet(200 * time.Millisecond) // nothing lowered, nothing pushed
	if r := copyReq("off"); r.Status != http.StatusNoContent {
		t.Fatalf("copy off %d", r.Status)
	}
	if m := cptest.Expect[wire.TabCopy](t, sock, wait); m.Copy != "off" {
		t.Fatalf("tab.copy %+v", m)
	}
	if got := me(); got != "off" {
		t.Fatalf("lowered to %q", got)
	}
	if r := copyReq("ask"); r.Status != http.StatusNoContent || me() != "off" {
		t.Fatalf("/v1/tabs/copy raised off to %q", me())
	}
	// Another session's lowering does not reach this one's tabs, and Bob's
	// reaches nothing of Alice's.
	if r := w.bob.Do(http.MethodPost, "/v1/tabs/copy", map[string]string{"machine_id": w.m.ID, "copy": "off"}); r.Status != http.StatusNoContent {
		t.Fatalf("bob copy %d", r.Status)
	}
}

// ---- presence and Stop sharing -----------------------------------------

// Presence is this resource's only; a guest's tab cannot
// stop sharing, nor can a tab stop another resource's share; the owner's
// Stop sharing from the tab ends the guest's tab session.
func TestTabPresenceAndStopSharing(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	s1 := w.give(w.bob, trm, "terminal.viewer")
	s2 := w.give(w.bob, trm2, "terminal.viewer")
	w.attached = []wire.Attachment{{Resource: trm, Sub: w.bobID, Mode: "view"}, {Resource: trm2, Sub: w.bobID, Mode: "view"},
		{Resource: trm, Sub: w.aliceID, Mode: "control"}}
	w.snap(item(s1), item(s2))
	owner := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	pr := cptest.Body[wire.PresenceResponse](t, owner.do(http.MethodGet, "/__lem/tab/presence", nil, nil), "presence.response")
	if len(pr.AttachedBy) != 2 {
		t.Fatalf("presence %+v", pr)
	}
	for _, x := range pr.AttachedBy {
		if x.Resource != trm {
			t.Fatalf("another resource's presence: %+v", x)
		}
	}
	guest := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm, s1.ID, ""))
	gs := guest.socket()
	eventually(t, "the guest's tab socket", func() bool { return w.h.Core.Hub.TabSockets() == 1 })
	gp := cptest.Body[wire.PresenceResponse](t, guest.do(http.MethodGet, "/__lem/tab/presence", nil, nil), "presence.response")
	for _, x := range gp.AttachedBy {
		if x.Resource != trm {
			t.Fatalf("a guest sees another resource: %+v", x)
		}
	}
	revoke := func(c *tabClient, shareID string) *cptest.Response {
		n := c.nonce()
		return c.do(http.MethodPost, "/__lem/tab/shares/"+shareID+"/revoke", map[string]string{"nonce": n,
			"jkt": c.key.jkt, "sig": c.key.sign(t, signed("revoke", c.origin(), n, shareID))}, nil)
	}
	if r := revoke(guest, s1.ID); r.Error() != "not_found" {
		t.Fatalf("a guest's tab stopped sharing: %d", r.Status)
	}
	if r := revoke(owner, s2.ID); r.Error() != "not_found" {
		t.Fatalf("a tab stopped another resource's share: %d", r.Status)
	}
	// A signature over another share ID.
	n := owner.nonce()
	if r := owner.do(http.MethodPost, "/__lem/tab/shares/"+s1.ID+"/revoke", map[string]string{"nonce": n,
		"jkt": owner.key.jkt, "sig": owner.key.sign(t, signed("revoke", owner.origin(), n, s2.ID))}, nil); r.Error() != "not_found" {
		t.Fatalf("a revoke signed for another share: %d", r.Status)
	}
	if r := revoke(owner, s1.ID); r.Status != http.StatusNoContent {
		t.Fatalf("stop sharing %d %s", r.Status, r.Body)
	}
	if st := w.stored(s1.ID); st.State == "active" {
		t.Fatalf("still active: %+v", st)
	}
	if code := gs.CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Fatalf("the guest's tab socket close %d", code)
	}
	if st := guest.state(); st != wire.TabShareEnded {
		t.Fatalf("the guest's tab %q", st)
	}
	if st := w.stored(s2.ID); st.State != "active" {
		t.Fatalf("the other share ended: %+v", st)
	}
}

// The owner's own tab gets the active shares of its one
// resource (what Stop sharing names, tied to presence by grantee_id), as
// the Workspace's owner view lists them; a guest's tab gets none, and no
// tab another resource's. tab.me names the owner in both, as the
// Workspace's guest view knows it.
func TestTabOwnerSharesAndMark(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	// On the same resource: a share Alice ended and an invitation nobody
	// has accepted. Neither is listed.
	ended := w.give(w.bob, trm, "terminal.typist")
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+ended.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	if grants, _ := revocations(w.ctl, 300*time.Millisecond); !slices.Contains(grants, ended.ID) {
		t.Fatalf("revoked grants %v", grants)
	}
	pending, _ := w.invite(trm, "terminal.viewer", "")
	s1 := w.give(w.bob, trm, "terminal.viewer")
	s2 := w.give(w.bob, trm2, "terminal.typist")
	w.attached = []wire.Attachment{{Resource: trm, Sub: w.bobID, Mode: "view"}, {Resource: trm, Sub: w.aliceID, Mode: "control"}}
	w.snap(item(s1), item(s2))
	list := cptest.Body[wire.ShareListResponse](t, w.alice.Do(http.MethodGet, "/v1/shares", nil), "share.list.response")
	var shown wire.ShareView
	for _, x := range list.Shares {
		if x.ID == s1.ID {
			shown = x
		}
	}
	owner := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	pr := cptest.Body[wire.PresenceResponse](t, owner.do(http.MethodGet, "/__lem/tab/presence", nil, nil), "presence.response")
	if len(pr.Shares) != 1 {
		t.Fatalf("the owner's tab's shares %+v (want %s only; ended %s, pending %s)", pr.Shares, s1.ID,
			ended.ID, pending.ID)
	}
	if x := pr.Shares[0]; x.ID != s1.ID || x.GranteeID != w.bobID || x.GranteeName != shown.GranteeName ||
		x.GranteeName == "" || x.Role != "terminal.viewer" || x.State != "active" {
		t.Fatalf("the owner's tab's share %+v (the Workspace shows %+v)", x, shown)
	}
	tied := false
	for _, e := range pr.AttachedBy {
		tied = tied || e.UserID == pr.Shares[0].GranteeID
	}
	if !tied {
		t.Fatalf("no presence entry ties to the share: %+v", pr.AttachedBy)
	}
	om := cptest.Body[wire.TabMeResponse](t, owner.do(http.MethodGet, "/__lem/tab/me", nil, nil), "tab.me.response")
	if om.OwnerID != w.aliceID || om.UserID != w.aliceID {
		t.Fatalf("the owner's tab.me owner %q user %q", om.OwnerID, om.UserID)
	}

	guest := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm, s1.ID, ""))
	gr := guest.do(http.MethodGet, "/__lem/tab/presence", nil, nil)
	if strings.Contains(string(gr.Body), `"shares"`) {
		t.Fatalf("a guest's tab got a share list: %s", gr.Body)
	}
	gp := cptest.Body[wire.PresenceResponse](t, gr, "presence.response")
	gm := cptest.Body[wire.TabMeResponse](t, guest.do(http.MethodGet, "/__lem/tab/me", nil, nil), "tab.me.response")
	if gm.OwnerID != w.aliceID || gm.UserID != w.bobID {
		t.Fatalf("the guest's tab.me owner %q user %q (want owner %s)", gm.OwnerID, gm.UserID, w.aliceID)
	}
	marked := 0
	for _, e := range gp.AttachedBy {
		if e.UserID == gm.OwnerID {
			marked++
		}
	}
	if marked != 1 {
		t.Fatalf("the guest's panel marks %d entries as the owner: %+v", marked, gp.AttachedBy)
	}

	// Another resource's tab of the owner lists that resource's share only.
	other := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm2, "", ""))
	op := cptest.Body[wire.PresenceResponse](t, other.do(http.MethodGet, "/__lem/tab/presence", nil, nil), "presence.response")
	if len(op.Shares) != 1 || op.Shares[0].ID != s2.ID || op.Shares[0].Role != "terminal.typist" {
		t.Fatalf("another resource's tab's shares %+v", op.Shares)
	}
}

// More active shares on one resource than presence.response's shares can
// hold (an owner's override, or a self-hosted deployment without a
// people-per-resource limit): the owner's presence still answers, with
// the first TabSharesMax by share ID, so that a poll never fails.
func TestTabOwnerSharesCapped(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	s1 := w.give(w.bob, trm, "terminal.viewer")
	// TabSharesMax more, after s1's by ID: ULIDs of now start 01[A-Y].
	w.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
		INSERT INTO shares (id, owner_user_id, tenant_id, machine_id, resource_id, resource_kind, role, state,
		lifetime, grantee_user_id, created_at, invite_expires_at, accepted_at, granted_at, not_after)
		SELECT printf('shr_01ZZZZZZZZZZZZZZZZZZZZ%04d', i), owner_user_id, tenant_id, machine_id, resource_id,
		resource_kind, role, state, lifetime, grantee_user_id, created_at, invite_expires_at, accepted_at, granted_at,
		not_after FROM n, shares WHERE id = ?`, live.TabSharesMax, s1.ID)
	ids := []string{s1.ID}
	for i := 1; i <= live.TabSharesMax; i++ {
		ids = append(ids, fmt.Sprintf("shr_01ZZZZZZZZZZZZZZZZZZZZ%04d", i))
	}
	owner := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	for range 2 { // the same list every poll
		r := owner.do(http.MethodGet, "/__lem/tab/presence", nil, nil)
		if r.Status != http.StatusOK {
			t.Fatalf("the owner's presence with %d active shares: %d %s", len(ids), r.Status, r.Body)
		}
		pr := cptest.Body[wire.PresenceResponse](t, r, "presence.response")
		if len(pr.Shares) != live.TabSharesMax {
			t.Fatalf("listed %d of %d", len(pr.Shares), len(ids))
		}
		for i, x := range pr.Shares {
			if x.ID != ids[i] {
				t.Fatalf("share %d is %s, want %s (the first %d by ID)", i, x.ID, ids[i], live.TabSharesMax)
			}
		}
	}
}

// With sharing off for the deployment, revoke answers not_found, so the
// owner's tab gets no shares to offer Stop sharing on, even while shares
// made before sharing was switched off are still active in the store.
func TestTabOwnerSharesNeedSharing(t *testing.T) {
	parallel(t)
	h := cptest.New(t, cptest.WithFastTiming, withOwnTabs)
	w := &sworld{t: t, h: h, alice: h.NewBrowser(), bob: h.NewBrowser()}
	w.alice.Login("idp", cptest.Alice.Subject)
	w.bob.Login("idp", cptest.Bob.Subject)
	_, _, w.aliceID = w.alice.Me()
	_, _, w.bobID = w.bob.Me()
	w.m = cptest.EnrollMachine(t, w.alice, h.NewEngine("192.0.2.10"))
	w.ctl = w.m.Connect(t, h)
	w.snap()
	now := time.Now().Unix()
	w.exec(`INSERT INTO shares (id, owner_user_id, tenant_id, machine_id, resource_id, resource_kind, role, state,
		lifetime, grantee_user_id, created_at, invite_expires_at, accepted_at, granted_at, not_after)
		SELECT 'shr_01ZZZZZZZZZZZZZZZZZZZZ0001', ?, tenant_id, id, ?, 'terminal', 'terminal.viewer', 'active', 3600, ?,
		?, ?, ?, ?, ? FROM machines WHERE id = ?`, w.aliceID, trm, w.bobID, now, now, now, now, now+3600, w.m.ID)
	owner := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	r := owner.do(http.MethodGet, "/__lem/tab/presence", nil, nil)
	if r.Status != http.StatusOK || strings.Contains(string(r.Body), `"shares"`) {
		t.Fatalf("the owner's presence with sharing off: %d %s", r.Status, r.Body)
	}
}

// ---- the resolution API -----------------------------------------------------

// GET /v1/tabs/resolve/{label} names a resource of the
// signed-in user's own or of a share they hold; another user's label, a
// malformed one, or an ended share's is the uniform not_found.
func TestTabResolve(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	label := func(userID, resource string) string {
		return strings.SplitN(tabHostFor(t, userID, w.m.ID, resource), ".", 2)[0]
	}
	r := w.alice.Do(http.MethodGet, "/v1/tabs/resolve/"+label(w.aliceID, app1), nil)
	if got := cptest.Body[wire.TabResolveResponse](t, r, "tab.resolve.response"); got.MachineID != w.m.ID || got.Resource != app1 || got.ShareID != "" {
		t.Fatalf("own app %+v", got)
	}
	if r := w.bob.Do(http.MethodGet, "/v1/tabs/resolve/"+label(w.aliceID, app1), nil); r.Error() != "not_found" {
		t.Fatalf("another user's label resolved: %d", r.Status)
	}
	s := w.share(trm, "terminal.viewer")
	r = w.bob.Do(http.MethodGet, "/v1/tabs/resolve/"+label(w.bobID, trm), nil)
	if got := cptest.Body[wire.TabResolveResponse](t, r, "tab.resolve.response"); got.ShareID != s.ID || got.Resource != trm {
		t.Fatalf("share %+v", got)
	}
	for _, bad := range []string{"a" + label(w.aliceID, trm)[1:], "t" + strings.Repeat("A", 20), "t1234", label(w.aliceID, trm) + "x"} {
		if r := w.alice.Do(http.MethodGet, "/v1/tabs/resolve/"+bad, nil); r.Error() != "not_found" {
			t.Fatalf("%q resolved: %d", bad, r.Status)
		}
	}
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatal(r.Status)
	}
	if r := w.bob.Do(http.MethodGet, "/v1/tabs/resolve/"+label(w.bobID, trm), nil); r.Error() != "not_found" {
		t.Fatalf("an ended share's label resolved: %d", r.Status)
	}
}

// tab.me gives the bar's names as the CP knows them, and a guest's role
// and owner; an app's upstream.
func TestTabMe(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, app1, "", "allow"))
	me := cptest.Body[wire.TabMeResponse](t, c.do(http.MethodGet, "/__lem/tab/me", nil, nil), "tab.me.response")
	if me.Kind != "app" || me.Resource != app1 || me.Upstream == nil || me.Upstream.Port != 5173 || me.Copy != "off" ||
		me.AccountName != "Alice" || me.ShareID != "" || me.UserID != w.aliceID {
		t.Fatalf("owner app %+v", me)
	}
	s := w.share(app2, use)
	g := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, app2, s.ID, ""))
	gm := cptest.Body[wire.TabMeResponse](t, g.do(http.MethodGet, "/__lem/tab/me", nil, nil), "tab.me.response")
	if gm.ShareID != s.ID || gm.Role != use || gm.OwnerName != "Alice" || gm.AccountName != "Bob" || gm.EngineVersion != "" {
		t.Fatalf("guest app %+v", gm)
	}
}

// ---- the t host -------------------------------------------------------

// withDashboard gives the harness a dashboard build holding the tab
// shell's document and one of its files.
func withDashboard(t *testing.T) func(*cptest.Setup) {
	dir := t.TempDir()
	for name, body := range map[string]string{
		"index.html":           "<!doctype html><title>D</title>",
		"__lem/tab/tab.html":   `<!doctype html><meta name="lem-build" content="__LEM_PUBLIC_ORIGIN__"><title>shell</title>`,
		"__lem/tab/shell.js":   "export {};",
		"assets/dashboard.js":  "export {};",
		"__lem/tab/sub/x.css":  "a{}",
		"__lem/tab/noext":      "x",
		"__lem/tab/page.html":  "<p>x",
		"__lem/tab/pic.SVG":    "<svg/>",
		"__lem/other/file.txt": "x",
		tabIconFile:            tabIconBytes,
	} {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return func(s *cptest.Setup) { s.Config.DashboardDir = dir }
}

// A t host serves the shell's document to a top-level
// navigation only, on any path, with the shell's headers and frame-src exactly
// its one a or r host; only the shell's files under /__lem/tab/; nothing
// of the runtime, the worker or /__bb/; and a and r hosts still refuse a
// top-level document.
func TestTabHostRouting(t *testing.T) {
	parallel(t)
	w := tabWorld(t, withDashboard(t))
	host := tabHostFor(t, w.aliceID, w.m.ID, trm)
	c := &tabClient{t: t, h: w.h, host: host, key: newTabKey(t), ip: "198.51.100.7"}
	nav := http.Header{"Sec-Fetch-Dest": {"document"}, "Sec-Fetch-Mode": {"navigate"}, "Sec-Fetch-Site": {"none"}}
	doc := func(path string) *cptest.Response { return c.do(http.MethodGet, path, nil, nav) }
	// Before any open: the document frames nothing.
	r := doc("/")
	if r.Status != http.StatusOK || !strings.Contains(r.Header.Get("Content-Security-Policy"), "frame-src 'none';") {
		t.Fatalf("document before an open: %d %q", r.Status, r.Header.Get("Content-Security-Policy"))
	}
	if !strings.Contains(string(r.Body), cptest.Origin) {
		t.Fatalf("the document is not spliced: %s", r.Body)
	}
	mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	r = doc("/__lem/tab/land")
	frame := "https://r" + host[1:]
	want := map[string]string{
		"Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
			"connect-src 'self' wss://" + host + "; frame-src " + frame + "; worker-src 'none'; base-uri 'none'; " +
			"form-action 'none'; frame-ancestors 'none'",
		"Cross-Origin-Opener-Policy":   "same-origin",
		"Cross-Origin-Resource-Policy": "same-origin",
		"Permissions-Policy":           "camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=(), clipboard-read=()",
		"Referrer-Policy":              "no-referrer",
		"Origin-Agent-Cluster":         "?1",
		"Cache-Control":                "no-store",
		"X-Robots-Tag":                 "noindex",
	}
	for k, v := range want {
		if got := r.Header.Get(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}
	// Any path is the document, a query and a fragment too.
	for _, p := range []string{"/x/y?z=1", "/__bb/start", "/__bitbang__/lem-frame.js", "/__lem/tab/me"} {
		if r := doc(p); r.Status != http.StatusOK || !strings.Contains(string(r.Body), "shell") {
			t.Errorf("document at %s: %d", p, r.Status)
		}
	}
	// An app's t host frames its a host, exactly.
	appHost := tabHostFor(t, w.aliceID, w.m.ID, app1)
	land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, app1, "", ""))
	w.h.Clock.Advance(2 * time.Minute) // the code gone: the tab session alone says it
	ac := &tabClient{t: t, h: w.h, host: appHost, key: newTabKey(t), ip: "198.51.100.7"}
	if csp := ac.do(http.MethodGet, "/", nil, nav).Header.Get("Content-Security-Policy"); !strings.Contains(csp,
		"frame-src https://a"+appHost[1:]+"; ") {
		t.Fatalf("an app tab's CSP %q", csp)
	}
	// Not a document: the refusal page.
	refused := func(name string, r *cptest.Response) {
		t.Helper()
		if r.Status != http.StatusForbidden || !strings.Contains(string(r.Body), "only works inside") {
			t.Errorf("%s: %d %s", name, r.Status, r.Body)
		}
	}
	for name, hdr := range map[string]http.Header{
		"iframe":            {"Sec-Fetch-Dest": {"iframe"}, "Sec-Fetch-Mode": {"navigate"}},
		"empty":             {"Sec-Fetch-Dest": {"empty"}, "Sec-Fetch-Mode": {"cors"}},
		"absent":            {"Sec-Fetch-Dest": nil, "Sec-Fetch-Mode": nil},
		"document, no-cors": {"Sec-Fetch-Dest": {"document"}, "Sec-Fetch-Mode": {"no-cors"}},
		"a worker":          {"Sec-Fetch-Dest": {"serviceworker"}, "Service-Worker": {"script"}},
	} {
		refused(name, c.do(http.MethodGet, "/", nil, hdr))
	}
	for _, p := range []string{"/__bb/start", "/__bb/term", "/__bitbang__/lem-frame.js", "/__bitbang__/label-sw.js",
		"/assets/dashboard.js", "/__lem/other/file.txt", "/__lem/tab/tab.html", "/__lem/tab/", "/__lem/tab/noext",
		"/__lem/tab/../other/file.txt", "/__lem/tab/%2e%2e/other/file.txt", "/__lem/tab/page.html", "/__lem/tab/pic.SVG"} {
		refused(p, c.do(http.MethodGet, p, nil, http.Header{"Sec-Fetch-Dest": {"script"}}))
	}
	refused("a POST to the document", c.do(http.MethodPost, "/", []byte("x"), nav))
	// The shell's own files.
	for _, p := range []string{"/__lem/tab/shell.js", "/__lem/tab/sub/x.css"} {
		r := c.do(http.MethodGet, p, nil, http.Header{"Sec-Fetch-Dest": {"script"}})
		if r.Status != http.StatusOK || r.Header.Get("X-Content-Type-Options") != "nosniff" ||
			r.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" ||
			r.Header.Get("Content-Security-Policy") != "default-src 'none'; frame-ancestors 'none'" {
			t.Errorf("shell file %s: %d", p, r.Status)
		}
	}
	// a and r hosts still refuse a top-level document, and the
	// dashboard never serves the shell's files.
	for _, h := range []string{"a" + host[1:], "r" + host[1:]} {
		x := &tabClient{t: t, h: w.h, host: h, key: c.key, ip: c.ip}
		refused(h, x.do(http.MethodGet, "/__bb/term", nil, nav))
	}
	if r := w.alice.Do(http.MethodGet, "/__lem/tab/tab.html", nil); r.Error() != "not_found" {
		t.Fatalf("the dashboard served the shell: %d", r.Status)
	}
}

// The shell's home-screen icon, as the build names it (tab.html's
// apple-touch-icon, under the shell's assets).
const (
	tabIconFile  = "__lem/tab/assets/apple-touch-icon-Ab12Cd34.png"
	tabIconBytes = "\x89PNG\r\n\x1a\nicon"
)

// The home-screen icon is one of the shell's files: a t
// host answers it the same, byte for byte and header for header, whoever
// asks and on whichever t host: with the open tab's session or none, with
// a cookie or none, and on a t host no open ever made. Its answer says
// nothing of a label's existence, and sets no cookie.
func TestTabHostIconSaysNothing(t *testing.T) {
	parallel(t)
	w := tabWorld(t, withDashboard(t))
	host := tabHostFor(t, w.aliceID, w.m.ID, trm)
	opened := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	// A t host of the same shape that no resource of anyone's has.
	unknown := "t" + strings.Repeat("z", 20) + host[21:]
	if !protocol.IsOriginHost(unknown, cptest.CrossSiteSuffix) || unknown == host {
		t.Fatalf("the unknown host %q", unknown)
	}
	path := "/" + tabIconFile
	type asked struct {
		name string
		c    *tabClient
		hdr  http.Header
	}
	none := &tabClient{t: t, h: w.h, host: host, key: newTabKey(t), ip: "198.51.100.8"}
	stranger := &tabClient{t: t, h: w.h, host: unknown, key: newTabKey(t), ip: "198.51.100.9"}
	cases := []asked{
		{"the open tab, its session", opened, http.Header{"Sec-Fetch-Dest": {"image"}}},
		{"the same host, no session", none, http.Header{"Sec-Fetch-Dest": {"image"}}},
		{"no Fetch Metadata (a home-screen fetch)", none, http.Header{"Sec-Fetch-Site": nil}},
		{"a cookie", none, http.Header{"Cookie": {"__Host-lem_session=x"}}},
		{"a t host no open made", stranger, http.Header{"Sec-Fetch-Dest": {"image"}}},
	}
	var first *cptest.Response
	for _, k := range cases {
		r := k.c.do(http.MethodGet, path, nil, k.hdr)
		if r.Status != http.StatusOK || string(r.Body) != tabIconBytes || r.Header.Get("Content-Type") != "image/png" {
			t.Fatalf("%s: %d %q %q", k.name, r.Status, r.Header.Get("Content-Type"), r.Body)
		}
		if r.Header.Get("Set-Cookie") != "" {
			t.Errorf("%s: the icon set a cookie", k.name)
		}
		r.Header.Del("Date")
		if first == nil {
			first = r
			continue
		}
		for name := range mergeHdr(first.Header, r.Header) {
			if a, b := first.Header.Values(name), r.Header.Values(name); !slices.Equal(a, b) {
				t.Errorf("%s: %s = %q, the open tab's %q", k.name, name, b, a)
			}
		}
	}
	if csp := first.Header.Get("Content-Security-Policy"); csp != "default-src 'none'; frame-ancestors 'none'" {
		t.Errorf("the icon's CSP %q", csp)
	}
}
