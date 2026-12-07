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

// Package probe is the end-to-end harness's protocol-level client: a
// stand-in for the dashboard and a resource frame that speaks the wire
// contract (internal/protocol/wire) to the real control plane and, over
// WebRTC, SWSP to the real engine. It signs in through the fake OIDC
// provider, approves enrollments, runs operations, opens connections with
// the host-proof check of ADR-0002 §9, and drives terminal, HTTP and
// WebSocket streams the way internal/control/web's runtime frames them.
//
// It is what a hostile app script can do too (it holds the frame's own
// certificate and permit), so the protocol-level security specs use it to
// plant attacks the browser runtime would never send. The tests are in
// probe_test.go (build tag e2e), run in the harness's probe container.
package probe

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"

	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Topology is what the probe needs to know about the harness.
type Topology struct {
	CP      string // the control plane's origin, https://app.lem.test
	Suffix  string // the resource-origin suffix, lemhost.test (cross-site, the default) or u.lem.test
	IdPSlug string // the fake OIDC issuer's slug in the CP configuration
	IdP     string // its issuer URL
	CAFile  string // the run's CA
	Logs    string // the shared log volume
}

// FromEnv reads the topology from LEM_E2E_* with the harness's defaults.
func FromEnv() Topology {
	get := func(k, d string) string {
		if v := os.Getenv(k); v != "" {
			return v
		}
		return d
	}
	return Topology{
		CP: get("LEM_E2E_CP", "https://app.lem.test"), Suffix: get("LEM_E2E_SUFFIX", "lemhost.test"),
		IdPSlug: get("LEM_E2E_IDP_SLUG", "idp"), IdP: get("LEM_E2E_IDP", "https://idp.lem.test"),
		CAFile: get("LEM_E2E_CA", "/certs/ca.crt"), Logs: get("LEM_E2E_LOGS", "/logs"),
	}
}

// TLSConfig trusts the run's CA only.
func (tp Topology) TLSConfig(t testing.TB) *tls.Config {
	pem, err := os.ReadFile(tp.CAFile)
	if err != nil {
		t.Fatalf("CA: %v", err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pem) {
		t.Fatal("CA: no certificate")
	}
	return &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
}

// Browser is one browser profile: a cookie jar on the control plane's
// origin and the headers a browser sends (Origin, Fetch Metadata).
type Browser struct {
	T      testing.TB
	Top    Topology
	Client *http.Client
	Jar    *cookiejar.Jar
	Sub    string // the user signed in, if any
	// UserID is the signed-in user's ID as /v1/me gave it at sign-in: the
	// user the dashboard's page is built for, which its connection
	// requests name.
	UserID string
}

// NewBrowser is an empty profile.
func NewBrowser(t testing.TB, tp Topology) *Browser {
	jar, _ := cookiejar.New(nil)
	return &Browser{T: t, Top: tp, Jar: jar, Client: &http.Client{
		Jar: jar, Timeout: 30 * time.Second,
		Transport:     &http.Transport{TLSClientConfig: tp.TLSConfig(t), ForceAttemptHTTP2: false},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

// UserHeader names the user a dashboard request's page was built for.
const UserHeader = "Lem-User"

// Raw sends one request to an absolute URL with hdr added, and, to the
// control plane, Lem-User naming b.UserID (the page's user) unless hdr
// has one.
func (b *Browser) Raw(method, u string, body []byte, hdr http.Header) (*http.Response, []byte) {
	b.T.Helper()
	req, err := http.NewRequest(method, u, bytes.NewReader(body))
	if err != nil {
		b.T.Fatal(err)
	}
	for k, vs := range hdr {
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
	if _, set := hdr[UserHeader]; !set && b.UserID != "" && strings.HasPrefix(u, b.Top.CP+"/") {
		req.Header.Set(UserHeader, b.UserID)
	}
	resp, err := b.Client.Do(req)
	if err != nil {
		b.T.Fatalf("%s %s: %v", method, u, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	return resp, raw
}

// navigate is a top-level navigation the user made on this origin.
func (b *Browser) navigate(u, site string) *http.Response {
	b.T.Helper()
	resp, _ := b.Raw(http.MethodGet, u, nil, http.Header{"Sec-Fetch-Site": {site}, "Sec-Fetch-Mode": {"navigate"}, "Sec-Fetch-Dest": {"document"}})
	return resp
}

// signIn follows a /auth/login or /auth/step-up redirect through the fake
// provider as sub, back to the callback.
func (b *Browser) signIn(start *http.Response, sub string) {
	b.T.Helper()
	if start.StatusCode != http.StatusFound {
		b.T.Fatalf("sign-in start: %d", start.StatusCode)
	}
	authz, err := url.Parse(start.Header.Get("Location"))
	if err != nil || authz.Scheme+"://"+authz.Host != b.Top.IdP {
		b.T.Fatalf("sign-in went to %q", start.Header.Get("Location"))
	}
	q := authz.Query()
	q.Set("login_hint", sub)
	authz.RawQuery = q.Encode()
	resp := b.navigate(authz.String(), "cross-site")
	if resp.StatusCode != http.StatusFound {
		b.T.Fatalf("provider: %d", resp.StatusCode)
	}
	cb := resp.Header.Get("Location")
	if !strings.HasPrefix(cb, b.Top.CP+"/auth/callback/") {
		b.T.Fatalf("provider redirected to %q", cb)
	}
	if resp := b.navigate(cb, "cross-site"); resp.StatusCode != http.StatusFound {
		b.T.Fatalf("callback: %d", resp.StatusCode)
	}
}

// Login signs sub in.
func (b *Browser) Login(sub string) {
	b.T.Helper()
	b.signIn(b.navigate(b.Top.CP+"/auth/login?issuer="+url.QueryEscape(b.Top.IdPSlug), "none"), sub)
	st, me := b.Me()
	if st != http.StatusOK {
		b.T.Fatalf("signed in as %s, but /v1/me says %d", sub, st)
	}
	b.Sub, b.UserID = sub, me.User.ID
}

// StepUp re-authenticates the session (approval needs a fresh one).
func (b *Browser) StepUp() {
	b.T.Helper()
	b.signIn(b.navigate(b.Top.CP+"/auth/step-up?return_to=/", "same-origin"), b.Sub)
}

// API sends a wire-contract HTTP body from this origin's page (a fetch
// with Origin and Sec-Fetch-Site: same-origin) and decodes the response
// named want through the contract. It returns the status and, for an
// error, the problem code.
func (b *Browser) API(method, path string, req any, want string, out any) (int, string) {
	b.T.Helper()
	st, p := b.APIProblem(method, path, req, want, out)
	return st, p.Code
}

// APIProblem is API with the whole problem of an error.
func (b *Browser) APIProblem(method, path string, req any, want string, out any) (int, wire.Problem) {
	b.T.Helper()
	var body []byte
	if req != nil {
		var err error
		if body, err = wire.Encode(wire.ChanHTTP, req); err != nil {
			b.T.Fatalf("encode %T: %v", req, err)
		}
	}
	hdr := http.Header{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"cors"}, "Sec-Fetch-Dest": {"empty"}}
	if method != http.MethodGet {
		hdr.Set("Origin", b.Top.CP)
	}
	if body != nil {
		hdr.Set("Content-Type", "application/json")
	}
	resp, raw := b.Raw(method, b.Top.CP+path, body, hdr)
	if resp.StatusCode >= 400 {
		v, err := wire.Decode(wire.ChanHTTP, "problem", raw)
		if err != nil {
			b.T.Fatalf("%s %s: %d with a body outside the contract: %s", method, path, resp.StatusCode, raw)
		}
		return resp.StatusCode, *v.(*wire.Problem)
	}
	if want != "" && out != nil {
		v, err := wire.Decode(wire.ChanHTTP, want, raw)
		if err != nil {
			b.T.Fatalf("%s %s: %s: %v (%s)", method, path, want, err, raw)
		}
		copyInto(out, v)
	}
	return resp.StatusCode, wire.Problem{}
}

// APIRaw is API without decoding: the status and the exact body bytes
// (the uniform-404 checks compare them).
func (b *Browser) APIRaw(method, path string, body []byte) (int, []byte) {
	b.T.Helper()
	hdr := http.Header{"Sec-Fetch-Site": {"same-origin"}, "Origin": {b.Top.CP}, "Content-Type": {"application/json"}}
	resp, raw := b.Raw(method, b.Top.CP+path, body, hdr)
	return resp.StatusCode, raw
}

// copyInto stores the decoded *T into out (a *T): wire types refuse
// encoding/json (ErrUseDecode), so this is a plain assignment.
func copyInto(out, v any) {
	reflect.ValueOf(out).Elem().Set(reflect.ValueOf(v).Elem())
}

// Me is GET /v1/me.
func (b *Browser) Me() (int, wire.MeResponse) {
	var me wire.MeResponse
	st, _ := b.API(http.MethodGet, "/v1/me", nil, "me.response", &me)
	return st, me
}

// Machines is GET /v1/machines.
func (b *Browser) Machines() []wire.MachineSummary {
	b.T.Helper()
	var ml wire.MachineListResponse
	if st, code := b.API(http.MethodGet, "/v1/machines", nil, "machine.list.response", &ml); st != http.StatusOK {
		b.T.Fatalf("machines: %d %s", st, code)
	}
	return ml.Machines
}

// Resources is GET /v1/machines/{id}/resources.
func (b *Browser) Resources(machineID string) (int, wire.ResourceListResponse) {
	var rl wire.ResourceListResponse
	st, _ := b.API(http.MethodGet, "/v1/machines/"+url.PathEscape(machineID)+"/resources", nil, "resource.list.response", &rl)
	return st, rl
}

// Logout is POST /auth/logout, as the dashboard sends it.
func (b *Browser) Logout() int {
	b.T.Helper()
	resp, _ := b.Raw(http.MethodPost, b.Top.CP+"/auth/logout", nil, http.Header{"Origin": {b.Top.CP}, "Sec-Fetch-Site": {"same-origin"}})
	return resp.StatusCode
}

// ULID is a fresh envelope id.
func ULID() string { return token.ULID(time.Now()) }

func env() wire.Envelope { return wire.Envelope{ID: ULID()} }

// Eventually polls cond every 250 ms for up to d.
func Eventually(t testing.TB, d time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(d)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out after %s waiting for %s", d, what)
		}
		time.Sleep(250 * time.Millisecond)
	}
}
