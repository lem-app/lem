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

// The deployment bundle's checks (ADR-0006 R-1; scripts/bundle-test.sh,
// deploy/test/): the production compose files, nginx, coturn and
// control.json, brought up in containers with a throwaway CA, Let's
// Encrypt's test server and a fake Route 53. They run only when
// LEM_E2E_BUNDLE is set; scripts/e2e.sh never sets it. Each security check
// is named so that the bundle test can plant the defect it guards against
// and see that one check fail (scripts/bundle-test.sh, the plant table).

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func bundleOnly(t *testing.T) {
	t.Helper()
	if os.Getenv("LEM_E2E_BUNDLE") == "" {
		t.Skip("the deployment bundle's checks run in scripts/bundle-test.sh only")
	}
}

// bundleHost is the dashboard's host name; bundleLabel a resource origin's.
func bundleHost() string  { u, _ := url.Parse(top.CP); return u.Hostname() }
func bundleLabel() string { return "aaaaaaaaaaaaaaaaaaaaa." + top.Suffix }

// client is a TLS client trusting the run's CA, over HTTP/1.1 or HTTP/2,
// following no redirect.
func bundleClient(t *testing.T, h2 bool) *http.Client {
	tc := top.TLSConfig(t)
	tr := &http.Transport{TLSClientConfig: tc, ForceAttemptHTTP2: h2, MaxIdleConnsPerHost: 16}
	if !h2 {
		tr.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
	}
	return &http.Client{Transport: tr, Timeout: 30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func bundleGet(t *testing.T, c *http.Client, rawurl, host string, hdr http.Header) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, rawurl, nil)
	if err != nil {
		t.Fatal(err)
	}
	if host != "" {
		req.Host = host
	}
	for k, vs := range hdr {
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
	resp, err := c.Do(req)
	if err != nil {
		t.Fatalf("GET %s (Host %s): %v", rawurl, host, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	return resp, body
}

// bundleTURN is the relay's name: coturn's turns: on TCP 443.
func bundleTURN() string { return "turn." + strings.TrimPrefix(bundleHost(), "app.") }

// TestBundleTLS: the terminator's certificate is the issued one, for the
// dashboard and the label wildcard; a name it does not serve gets no
// certificate at all; the key exchange and the certificate key of every
// TLS endpoint in the bundle (nginx's two kinds of names, coturn's
// turns:), and the protocol versions each accepts (ADR-0006 §4.2-§4.4,
// amended 2026-12-03).
func TestBundleTLS(t *testing.T) {
	bundleOnly(t)
	addr := net.JoinHostPort(bundleHost(), "443")
	// curves: none means Go's default (X25519MLKEM768 first). Go ignores
	// their order and sends one key share, for the first of its own order
	// that is listed (the hybrid with an X25519 one beside it).
	dialTo := func(host, name string, min, max uint16, curves ...tls.CurveID) (*tls.Conn, error) {
		tc := top.TLSConfig(t)
		tc.ServerName, tc.MinVersion, tc.MaxVersion = name, min, max
		tc.CurvePreferences = curves
		d := &net.Dialer{Timeout: 10 * time.Second}
		return tls.DialWithDialer(d, "tcp", net.JoinHostPort(host, "443"), tc)
	}
	dial := func(name string, min, max uint16) (*tls.Conn, error) { return dialTo(bundleHost(), name, min, max) }
	// Every TLS endpoint: the dashboard's name and a label host on nginx,
	// and coturn's turns:.
	type endpoint struct{ host, name string }
	app, label, turn := endpoint{bundleHost(), bundleHost()}, endpoint{bundleHost(), bundleLabel()}, endpoint{bundleTURN(), bundleTURN()}
	t.Run("issued-certificate", func(t *testing.T) {
		for _, name := range []string{bundleHost(), bundleLabel()} {
			c, err := dial(name, tls.VersionTLS12, 0)
			if err != nil {
				t.Fatalf("SECURE: TLS to %s: %v", name, err)
			}
			leaf := c.ConnectionState().PeerCertificates[0]
			if err := leaf.VerifyHostname(name); err != nil {
				t.Errorf("SECURE: %s: %v", name, err)
			}
			if !strings.Contains(leaf.Issuer.String(), "Pebble") {
				t.Errorf("SECURE: %s's certificate is not the one lego obtained from the ACME server: issuer %s", name, leaf.Issuer)
			}
			c.Close()
		}
	})
	t.Run("reject-unknown-name", func(t *testing.T) {
		// Whether any certificate is presented at all, valid for the name or
		// not: without ssl_reject_handshake nginx would hand out the
		// dashboard's certificate to whoever asks for another name.
		tc := &tls.Config{ServerName: "nobody-serves-this." + strings.TrimPrefix(bundleHost(), "app."),
			InsecureSkipVerify: true, MinVersion: tls.VersionTLS12} // the point is to see what is presented
		c, err := tls.DialWithDialer(&net.Dialer{Timeout: 10 * time.Second}, "tcp", addr, tc)
		if err == nil {
			cn := c.ConnectionState().PeerCertificates[0].Subject
			c.Close()
			t.Fatalf("SECURE: a name nginx does not serve got a handshake (certificate %s): ssl_reject_handshake is missing", cn)
		}
	})
	// (a) A client that offers the hybrid (Go's default) gets it, over TLS
	// 1.3: on nginx, ssl_ecdh_curve's first tuple; on coturn, OpenSSL's
	// default list.
	hybrid := func(t *testing.T, e endpoint) {
		c, err := dialTo(e.host, e.name, tls.VersionTLS12, 0)
		if err != nil {
			t.Fatalf("SECURE: TLS to %s: %v", e.name, err)
		}
		defer c.Close()
		cs := c.ConnectionState()
		if cs.Version != tls.VersionTLS13 || cs.CurveID != tls.X25519MLKEM768 {
			t.Errorf("SECURE: %s negotiated %s with %s; want TLS 1.3 with X25519MLKEM768, the post-quantum hybrid",
				e.name, tls.VersionName(cs.Version), cs.CurveID)
		}
	}
	t.Run("hybrid", func(t *testing.T) { hybrid(t, app); hybrid(t, label) })
	t.Run("hybrid-turn", func(t *testing.T) { hybrid(t, turn) })
	// (b) A classical client (no hybrid) that supports P-384 gets P-384
	// from nginx, though its one key share is for X25519 or P-256:
	// ssl_ecdh_curve's second tuple, by a HelloRetryRequest. coturn sets
	// no preference; the log line says what such a client gets there.
	t.Run("classical-p384", func(t *testing.T) {
		for _, curves := range [][]tls.CurveID{
			{tls.X25519, tls.CurveP256, tls.CurveP384}, // an X25519 key share
			{tls.CurveP256, tls.CurveP384},             // a P-256 key share
		} {
			for _, e := range []endpoint{app, label} {
				c, err := dialTo(e.host, e.name, tls.VersionTLS13, 0, curves...)
				if err != nil {
					t.Fatalf("SECURE: TLS 1.3 to %s offering %v: %v", e.name, curves, err)
				}
				if got := c.ConnectionState().CurveID; got != tls.CurveP384 {
					t.Errorf("SECURE: %s: a classical client offering %v got %s; want P-384 (ssl_ecdh_curve's second tuple)", e.name, curves, got)
				}
				c.Close()
			}
		}
		if c, err := dialTo(turn.host, turn.name, tls.VersionTLS13, 0, tls.X25519, tls.CurveP256, tls.CurveP384); err == nil {
			t.Logf("coturn: a classical client offering X25519, P-256 and P-384 (an X25519 key share) gets %s", c.ConnectionState().CurveID)
			c.Close()
		}
	})
	// (c) Every endpoint's certificate key is ECDSA P-384 (LEGO_KEY_TYPE).
	// coturn's in its own subtest, so that the key type plant shows coturn
	// took the renewed certificate (SIGUSR2), not only nginx.
	keyType := func(t *testing.T, e endpoint) {
		c, err := dialTo(e.host, e.name, tls.VersionTLS12, 0)
		if err != nil {
			t.Fatalf("SECURE: TLS to %s: %v", e.name, err)
		}
		leaf := c.ConnectionState().PeerCertificates[0]
		c.Close()
		k, ok := leaf.PublicKey.(*ecdsa.PublicKey)
		if !ok || k.Curve != elliptic.P384() {
			desc := fmt.Sprintf("%T", leaf.PublicKey)
			if ok {
				desc = "ECDSA " + k.Curve.Params().Name
			}
			t.Errorf("SECURE: %s's certificate key is %s; want ECDSA P-384 (LEGO_KEY_TYPE EC384)", e.name, desc)
		}
	}
	t.Run("key-type", func(t *testing.T) { keyType(t, app); keyType(t, label) })
	t.Run("key-type-turn", func(t *testing.T) { keyType(t, turn) })
	// (d) nginx: TLS 1.2 and 1.3, nothing older; 1.2 stays for Route 53's
	// HTTPS check (ADR-0006 §4.3).
	t.Run("protocols", func(t *testing.T) {
		if c, err := dial(bundleHost(), tls.VersionTLS10, tls.VersionTLS11); err == nil {
			c.Close()
			t.Fatal("SECURE: TLS 1.1 was accepted")
		}
		for _, v := range []uint16{tls.VersionTLS12, tls.VersionTLS13} {
			c, err := dial(bundleHost(), v, v)
			if err != nil {
				t.Fatalf("TLS %x: %v", v, err)
			}
			c.Close()
		}
	})
	// (d) coturn's turns:: TLS 1.2 and 1.3, nothing older (coturn's default
	// minimum and OpenSSL's security level). 1.2 is a compatibility pin, not
	// a control: browsers' TURN-over-TLS is not measured (ADR-0006 §4.4).
	t.Run("protocols-turn", func(t *testing.T) {
		if c, err := dialTo(turn.host, turn.name, tls.VersionTLS10, tls.VersionTLS11); err == nil {
			v := c.ConnectionState().Version
			c.Close()
			t.Fatalf("SECURE: turns: accepted %s; want TLS 1.2 or later", tls.VersionName(v))
		}
		for _, v := range []uint16{tls.VersionTLS12, tls.VersionTLS13} {
			c, err := dialTo(turn.host, turn.name, v, v)
			if err != nil {
				t.Fatalf("turns: TLS %x: %v", v, err)
			}
			c.Close()
		}
	})
}

// TestBundleHeaders: what the terminator adds to responses (HSTS on the
// dashboard and the label hosts, nothing else), the port-80 redirect for
// the dashboard's name only, and no version in Server.
func TestBundleHeaders(t *testing.T) {
	bundleOnly(t)
	c := bundleClient(t, false)
	const hsts = "max-age=31536000"
	t.Run("hsts-app", func(t *testing.T) {
		resp, _ := bundleGet(t, c, top.CP+"/", "", nil)
		if got := resp.Header.Get("Strict-Transport-Security"); got != hsts {
			t.Fatalf("SECURE: the dashboard's HSTS is %q, want %q (no includeSubDomains, no preload)", got, hsts)
		}
	})
	t.Run("hsts-label", func(t *testing.T) {
		resp, _ := bundleGet(t, c, "https://"+bundleLabel()+"/", "", nil)
		if got := resp.Header.Get("Strict-Transport-Security"); got != hsts {
			t.Fatalf("SECURE: a label host's HSTS is %q, want %q", got, hsts)
		}
	})
	t.Run("cp-headers-unchanged", func(t *testing.T) {
		resp, body := bundleGet(t, c, top.CP+"/", "", nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "<html") {
			t.Fatalf("the dashboard does not load through the terminator: %d %.200s", resp.StatusCode, body)
		}
		if resp.Header.Get("Content-Security-Policy") == "" {
			t.Errorf("SECURE: the dashboard's Content-Security-Policy did not come through")
		}
		if v := resp.Header.Get("X-Frame-Options"); v != "" {
			t.Errorf("SECURE: the terminator added X-Frame-Options %q (ADR-0003 §9.3: frame-ancestors only)", v)
		}
		if s := resp.Header.Get("Server"); strings.ContainsAny(s, "0123456789") {
			t.Errorf("Server header %q shows a version (server_tokens)", s)
		}
		resp, _ = bundleGet(t, c, top.CP+"/v1/me", "", nil)
		if resp.Header.Get("Cache-Control") != "no-store" {
			t.Errorf("the API's Cache-Control is %q", resp.Header.Get("Cache-Control"))
		}
	})
	t.Run("redirect-app-only", func(t *testing.T) {
		plain := &http.Client{Timeout: 10 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		resp, err := plain.Get("http://" + bundleHost() + "/machines?x=1")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusMovedPermanently || resp.Header.Get("Location") != top.CP+"/machines?x=1" {
			t.Fatalf("port 80: %d %q", resp.StatusCode, resp.Header.Get("Location"))
		}
		req, _ := http.NewRequest(http.MethodGet, "http://"+bundleHost()+"/", nil)
		req.Host = bundleLabel()
		if resp, err := plain.Do(req); err == nil {
			resp.Body.Close()
			t.Fatalf("SECURE: port 80 answered a host other than the dashboard's: %d", resp.StatusCode)
		}
	})
	// The relay meter's report path, from anywhere but the TURN address
	// (LEM_TURN_REPORT_FROM): nginx's own 403, before the CP sees a byte
	// (ADR-0006 Appendix C.5; review relay-allowance-1 S-6). Without the
	// restriction the CP answers (here, with no allowance, its not_found).
	t.Run("relay-report-turn-only", func(t *testing.T) {
		req, _ := http.NewRequest(http.MethodPost, top.CP+"/v1/relay/report", strings.NewReader("{}"))
		req.Header.Set("Content-Type", "application/json")
		resp, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || strings.Contains(string(body), `"code"`) {
			t.Fatalf("SECURE: the relay report path from the probe's address: %d %.200s, want nginx's 403", resp.StatusCode, body)
		}
	})
	// A request whose query the access log must not show (the bundle test
	// greps nginx's log for the mark).
	t.Run("query-mark", func(t *testing.T) {
		bundleGet(t, c, top.CP+"/auth/callback/"+top.IdPSlug+"?code=LEMQUERYMARK&state=LEMQUERYMARK", "", nil)
	})
}

// TestBundleHealthz reads /healthz: LEM_E2E_HEALTHZ says what to expect
// (200, or 503 while the self-check holds a warning).
func TestBundleHealthz(t *testing.T) {
	bundleOnly(t)
	want := os.Getenv("LEM_E2E_HEALTHZ")
	if want == "" {
		t.Skip("LEM_E2E_HEALTHZ not set")
	}
	resp, body := bundleGet(t, bundleClient(t, false), top.CP+"/healthz", "", nil)
	if fmt.Sprint(resp.StatusCode) != want {
		t.Fatalf("SECURE: /healthz %d (%q), want %s", resp.StatusCode, body, want)
	}
}

// TestBundleSignUp: signup "allowlist" with the production control.json:
// an identity nobody allowed is refused and gets no session (ADR-0006
// §7.2's manual check before DNS is published, automated).
func TestBundleSignUp(t *testing.T) {
	bundleOnly(t)
	b := NewBrowser(t, top)
	start := b.navigate(top.CP+"/auth/login?issuer="+url.QueryEscape(top.IdPSlug), "none")
	authz, _ := url.Parse(start.Header.Get("Location"))
	q := authz.Query()
	q.Set("login_hint", "carol")
	authz.RawQuery = q.Encode()
	resp := b.navigate(authz.String(), "cross-site")
	cb := resp.Header.Get("Location")
	resp, body := b.Raw(http.MethodGet, cb, nil, http.Header{"Sec-Fetch-Site": {"cross-site"}, "Sec-Fetch-Mode": {"navigate"},
		"Sec-Fetch-Dest": {"document"}, "X-Real-IP": {"203.0.113.77"}})
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), "<h1>No access yet</h1>") {
		t.Fatalf("SECURE: carol, whom nobody allowed, signed in: %d %.200s", resp.StatusCode, body)
	}
	if st, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("SECURE: a refused sign-in has a session: /v1/me %d", st)
	}
}

// TestBundleRelayDeniesInward: the production coturn configuration refuses
// relaying to private, loopback and link-local peers (the metadata service
// included), whatever credential is used; a public peer, and a peer it
// allows, still work.
func TestBundleRelayDeniesInward(t *testing.T) {
	bundleOnly(t)
	c := selfMinted(t, "turn."+strings.TrimPrefix(bundleHost(), "app.")+":3478", "bundleprobezzzzz", 5*time.Minute)
	a, err := allocate(c)
	if err != nil {
		t.Fatalf("allocate: %v", err)
	}
	defer a.Release()
	t.Run("inward", func(t *testing.T) {
		for _, peer := range []string{"10.0.0.1:9", "169.254.169.254:80", "172.16.0.1:9", "192.168.1.1:9", "127.0.0.1:9", "100.64.0.1:9"} {
			addr, _ := net.ResolveUDPAddr("udp4", peer)
			if _, err := a.relay.WriteTo([]byte("x"), addr); err == nil || !strings.Contains(err.Error(), "403") {
				t.Errorf("SECURE: a relay to %s was permitted (err %v)", peer, err)
			}
		}
		// The probe's own address is on the test's /24, allowed for the run.
		self, err := net.Dial("udp4", c.Server)
		if err != nil {
			t.Fatal(err)
		}
		mine := self.LocalAddr().(*net.UDPAddr)
		self.Close()
		if _, err := a.relay.WriteTo([]byte("x"), &net.UDPAddr{IP: mine.IP, Port: 9}); err != nil {
			t.Fatalf("a relay to an allowed peer (%s) failed: %v", mine.IP, err)
		}
	})
	// A public peer, outside the run's allowed-peer-ip (its /24): coturn
	// grants the permission on the address alone (the network has no route
	// to it). denied-peer-ip=::-::ffff:ffff refused every IPv4 peer here.
	t.Run("public-peer", func(t *testing.T) {
		if _, err := a.relay.WriteTo([]byte("x"), &net.UDPAddr{IP: net.IPv4(1, 1, 1, 1), Port: 9}); err != nil {
			t.Errorf("a relay to the public peer 1.1.1.1 was refused: %v", err)
		}
	})
}

// ---- the terminator, with an echo backend in lem-control's place -----------

func echoOnly(t *testing.T) {
	t.Helper()
	bundleOnly(t)
	if os.Getenv("LEM_E2E_ECHO") == "" {
		t.Skip("needs the echo backend in lem-control's place (scripts/bundle-test.sh)")
	}
}

type echoReply struct {
	Host      string              `json:"host"`
	URI       string              `json:"uri"`
	Remote    string              `json:"remote"`
	Headers   map[string][]string `json:"headers"`
	CookieLen int                 `json:"cookie_len"`
}

func echoGet(t *testing.T, c *http.Client, rawurl, host string, hdr http.Header) (*http.Response, echoReply) {
	t.Helper()
	resp, body := bundleGet(t, c, rawurl, host, hdr)
	var r echoReply
	if resp.StatusCode == http.StatusOK {
		if err := json.Unmarshal(body, &r); err != nil {
			t.Fatalf("not the echo backend: %v: %.200s", err, body)
		}
	}
	return resp, r
}

// myIP is this container's address towards the terminator.
func myIP(t *testing.T) string {
	c, err := net.Dial("udp4", net.JoinHostPort(bundleHost(), "443"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).IP.String()
}

// TestBundleTerminator: ADR-0006 §4.3's table, request side, checked on
// what reaches the backend.
func TestBundleTerminator(t *testing.T) {
	echoOnly(t)
	h1 := bundleClient(t, false)
	t.Run("host-verbatim", func(t *testing.T) {
		_, r := echoGet(t, h1, top.CP+"/v1/x", bundleHost()+":443", nil)
		if r.Host != bundleHost()+":443" {
			t.Fatalf("SECURE: the backend got Host %q for %q: the terminator rewrote it ($host instead of $http_host)", r.Host, bundleHost()+":443")
		}
	})
	t.Run("x-real-ip", func(t *testing.T) {
		_, r := echoGet(t, h1, top.CP+"/v1/x", "", http.Header{"X-Real-Ip": {"203.0.113.9"}, "X-Forwarded-For": {"203.0.113.10"}})
		if got := r.Headers["X-Real-Ip"]; len(got) != 1 || got[0] != myIP(t) {
			t.Fatalf("SECURE: the backend got X-Real-IP %q, want the peer's %s (a client-chosen one reaches the CP's rate limits)", got, myIP(t))
		}
		if got := r.Headers["X-Forwarded-For"]; len(got) != 0 {
			t.Errorf("SECURE: X-Forwarded-For %q passed on", got)
		}
	})
	t.Run("cookie-label-stripped", func(t *testing.T) {
		_, r := echoGet(t, h1, "https://"+bundleLabel()+"/x", "", http.Header{"Cookie": {"__Host-lem_session=s; other=1"}})
		if r.CookieLen != 0 {
			t.Fatalf("SECURE: a label host passed a %d-byte Cookie to the CP (ADR-0003 §8.3)", r.CookieLen)
		}
	})
	t.Run("cookie-app-passed", func(t *testing.T) {
		_, r := echoGet(t, h1, top.CP+"/v1/x", "", http.Header{"Cookie": {"__Host-lem_session=s"}})
		if r.CookieLen != len("__Host-lem_session=s") {
			t.Fatalf("the dashboard's Cookie did not pass unchanged: %d bytes", r.CookieLen)
		}
	})
	big := "__Host-lem_session=s; flood=" + strings.Repeat("x", 700<<10)
	for _, h2 := range []bool{false, true} {
		name := "big-cookie-h1"
		if h2 {
			name = "big-cookie-h2"
		}
		t.Run(name, func(t *testing.T) {
			resp, r := echoGet(t, bundleClient(t, h2), top.CP+"/v1/x", "", http.Header{"Cookie": {big}})
			if (resp.ProtoMajor == 2) != h2 {
				t.Fatalf("spoke HTTP/%d", resp.ProtoMajor)
			}
			if resp.StatusCode != http.StatusOK || r.CookieLen != len(big) {
				t.Fatalf("SECURE: a %d-byte Cookie (ADR-0003 §8.1, O-20) over HTTP/%d: %d, %d bytes reached the CP",
					len(big), resp.ProtoMajor, resp.StatusCode, r.CookieLen)
			}
		})
		// Nearly the 1 MB lem-control accepts, on two lines: what
		// large_client_header_buffers 2 1m must still pass (review deploy-bundle-3 N5).
		t.Run(strings.Replace(name, "cookie", "headers", 1), func(t *testing.T) {
			pad := strings.Repeat("p", 300<<10)
			resp, r := echoGet(t, bundleClient(t, h2), top.CP+"/v1/x", "", http.Header{"Cookie": {big}, "X-Lem-Pad": {pad}})
			if (resp.ProtoMajor == 2) != h2 {
				t.Fatalf("spoke HTTP/%d", resp.ProtoMajor)
			}
			if resp.StatusCode != http.StatusOK || r.CookieLen != len(big) || len(r.Headers["X-Lem-Pad"]) != 1 ||
				len(r.Headers["X-Lem-Pad"][0]) != len(pad) {
				t.Fatalf("SECURE: %d bytes of headers (a %d-byte Cookie and a %d-byte header) over HTTP/%d: %d, the Cookie %d bytes",
					len(big)+len(pad), len(big), len(pad), resp.ProtoMajor, resp.StatusCode, r.CookieLen)
			}
		})
	}
	t.Run("request-headers-unchanged", func(t *testing.T) {
		hdr := http.Header{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"cors"}, "Sec-Fetch-Dest": {"empty"},
			"Service-Worker": {"script"}, "Referer": {top.CP + "/m"}}
		_, r := echoGet(t, h1, top.CP+"/v1/x", "", hdr)
		for k, v := range hdr {
			if got := r.Headers[k]; len(got) != 1 || got[0] != v[0] {
				t.Errorf("SECURE: %s reached the CP as %q, sent %q", k, got, v)
			}
		}
		if got := r.Headers["Origin"]; len(got) != 0 {
			t.Errorf("SECURE: the terminator added Origin %q to a request that had none", got)
		}
	})
}

// TestBundleTerminatorIdle: a WebSocket through the terminator stays open
// past 90 s of silence (engines' control channels and signaling sockets).
// A read is pending throughout, so a terminator that closes the socket
// earlier (nginx's default proxy_read_timeout, 60 s) fails the test when it
// does, not at 95 s.
func TestBundleTerminatorIdle(t *testing.T) {
	echoOnly(t)
	d := websocket.Dialer{TLSClientConfig: top.TLSConfig(t), HandshakeTimeout: 10 * time.Second}
	ws, resp, err := d.Dial("wss://"+bundleHost()+"/v1/signaling", http.Header{"Origin": {top.CP}})
	if err != nil {
		t.Fatalf("WebSocket upgrade through the terminator: %v (%v)", err, resp)
	}
	defer ws.Close()
	type read struct {
		msg []byte
		err error
	}
	got := make(chan read, 1)
	go func() {
		_, msg, err := ws.ReadMessage()
		got <- read{msg, err}
	}()
	start := time.Now()
	select {
	case r := <-got:
		t.Fatalf("SECURE: a WebSocket idle for %s was closed by the terminator: %v %q", time.Since(start).Round(time.Second), r.err, r.msg)
	case <-time.After(95 * time.Second):
	}
	if err := ws.WriteMessage(websocket.TextMessage, []byte("still-there")); err != nil {
		t.Fatalf("SECURE: a WebSocket idle for 95 s was closed (write): %v", err)
	}
	select {
	case r := <-got:
		if r.err != nil || string(r.msg) != "still-there" {
			t.Fatalf("SECURE: a WebSocket idle for 95 s was closed by the terminator: %v %q", r.err, r.msg)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("SECURE: a WebSocket idle for 95 s answered nothing within 10 s")
	}
}

// TestBundleConnLimit: one address holds at most 64 HTTP/1.1 connections
// at once (limit_conn lem_h1): 80 WebSockets from here, through the
// terminator to the echo backend, some refused, most accepted.
func TestBundleConnLimit(t *testing.T) {
	echoOnly(t)
	d := websocket.Dialer{TLSClientConfig: top.TLSConfig(t), HandshakeTimeout: 10 * time.Second}
	var open []*websocket.Conn
	refused := 0
	for i := 0; i < 80; i++ {
		ws, resp, err := d.Dial("wss://"+bundleHost()+"/v1/signaling", http.Header{"Origin": {top.CP}})
		if err != nil {
			if resp != nil && resp.StatusCode == http.StatusTooManyRequests {
				refused++
				continue
			}
			t.Fatalf("WebSocket %d: %v", i, err)
		}
		open = append(open, ws)
	}
	for _, ws := range open {
		ws.Close()
	}
	if refused == 0 {
		t.Fatalf("SECURE: 80 requests at once from one address were all accepted (limit_conn)")
	}
	if len(open) < 60 {
		t.Errorf("only %d of 80 accepted: the limit is below 64", len(open))
	}
	time.Sleep(2 * time.Second)
}

// h2Transport sends every request to the dashboard's address over HTTP/2,
// with the request's own Host as :authority: what a browser does when it
// coalesces the dashboard and every label host onto the connection it
// opened for the dashboard (one certificate, one address). Where a browser
// queues requests past the server's 128 streams, this client may open a
// second connection: more at once than a browser, never less.
func h2Transport(t *testing.T) *http.Transport {
	t.Helper()
	tr := &http.Transport{TLSClientConfig: top.TLSConfig(t), ForceAttemptHTTP2: true, MaxIdleConnsPerHost: 8}
	t.Cleanup(tr.CloseIdleConnections)
	return tr
}

// h2Get is one GET to the dashboard's address with Host host over tr; it
// fails the test if the answer did not come over HTTP/2.
func h2Get(t *testing.T, tr *http.Transport, host, p string, hdr http.Header) (int, []byte, error) {
	req, _ := http.NewRequest(http.MethodGet, "https://"+bundleHost()+p, nil)
	req.Host = host
	for k, v := range hdr {
		req.Header[k] = v
	}
	resp, err := tr.RoundTrip(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if resp.ProtoMajor != 2 {
		return resp.StatusCode, body, fmt.Errorf("answered over %s, not HTTP/2", resp.Proto)
	}
	return resp.StatusCode, body, err
}

// TestBundleConnLimitH2: one address holds at most 512 HTTP/2 requests at
// once (limit_conn lem_h2): five connections of 128 held requests each
// (the echo backend answers /__echo_hold after 8 s), some refused, at
// least 500 accepted. /v1/ has no rate limit, so a 429 is limit_conn's.
func TestBundleConnLimitH2(t *testing.T) {
	echoOnly(t)
	var ok, refused, other atomic.Int64
	var wg sync.WaitGroup
	for c := 0; c < 5; c++ {
		tr := h2Transport(t)
		for i := 0; i < 128; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				st, _, err := h2Get(t, tr, bundleHost(), "/v1/__echo_hold", nil)
				if err != nil {
					other.Add(1)
					return
				}
				switch st {
				case http.StatusOK:
					ok.Add(1)
				case http.StatusTooManyRequests:
					refused.Add(1)
				default:
					other.Add(1)
				}
			}()
		}
	}
	wg.Wait()
	t.Logf("640 HTTP/2 requests held at once: %d answered, %d refused (429), %d other", ok.Load(), refused.Load(), other.Load())
	if refused.Load() == 0 {
		t.Fatalf("SECURE: 640 HTTP/2 requests at once from one address were all accepted (limit_conn lem_h2)")
	}
	if ok.Load() < 500 {
		t.Errorf("only %d of 640 accepted: the HTTP/2 limit is below 512", ok.Load())
	}
}

// pageRef: a same-origin reference in an HTML or JavaScript file, as a
// browser would fetch it: src/href, static and dynamic imports, CSS url().
var pageRef = regexp.MustCompile(`(?:src|href)="([^"#?]+)"|(?:from|import)\s*\(?\s*["']([^"'?#]+)["']|url\(\s*["']?([^"')?#]+)["']?\s*\)`)

type pageFile struct {
	host, path, dest string
	sw               bool
}

// TestBundlePageLoad: what one person's browser does when it restores the
// dashboard with ten frames open (five terminals, five apps), and then
// reloads it all, from one address through the production nginx: every
// file of the dashboard and of each frame's closure, the API calls of the
// first render, over HTTP/2 to the dashboard's address with each host as
// :authority (h2Transport), each round all at
// once, and eight signaling WebSockets (HTTP/1.1, the CP's most per session) held throughout. No
// request may get 429 or 503 (review deploy-bundle-2 M1: limit_conn
// counts every HTTP/2 request). The numbers are logged.
func TestBundlePageLoad(t *testing.T) {
	bundleOnly(t)
	if os.Getenv("LEM_E2E_ECHO") != "" {
		t.Skip("needs lem-control")
	}
	b := NewBrowser(t, top)
	b.Login(alice)
	cpURL, _ := url.Parse(top.CP)
	var cookie []string
	for _, c := range b.Jar.Cookies(cpURL) {
		cookie = append(cookie, c.Name+"="+c.Value)
	}
	tr := h2Transport(t)
	get := func(f pageFile) (int, []byte, error) {
		hdr := http.Header{"Sec-Fetch-Dest": {f.dest}, "Sec-Fetch-Site": {"same-origin"}}
		if f.dest == "iframe" {
			hdr.Set("Sec-Fetch-Site", "cross-site")
			hdr.Set("Sec-Fetch-Mode", "navigate")
		}
		if f.sw {
			hdr.Set("Service-Worker", "script")
		}
		if f.host == bundleHost() && len(cookie) > 0 {
			hdr.Set("Cookie", strings.Join(cookie, "; "))
		}
		if f.host == bundleHost() && strings.HasPrefix(f.path, "/v1/") && f.path != "/v1/me" {
			hdr.Set(UserHeader, b.UserID) // as the dashboard names its user (ADR-0003 notes §H)
		}
		return h2Get(t, tr, f.host, f.path, hdr)
	}
	// The closure of each entry document, discovered once, one request at a
	// time: only what answered 200 then is loaded in the rounds (a string
	// in minified code that merely looks like a path is dropped).
	dests := map[string]string{".js": "script", ".mjs": "script", ".css": "style", ".woff2": "font", ".woff": "font",
		".ttf": "font", ".png": "image", ".svg": "image", ".ico": "image"}
	closure := func(entry pageFile) []pageFile {
		seen := map[string]bool{entry.path: true}
		queue := []pageFile{entry}
		var out []pageFile
		for len(queue) > 0 {
			f := queue[0]
			queue = queue[1:]
			st, body, err := get(f)
			if err != nil || st != http.StatusOK {
				if len(out) == 0 {
					t.Fatalf("discovering %s%s: %d %v", f.host, f.path, st, err)
				}
				t.Logf("discovery: %s%s answered %d: not a file the page loads, dropped", f.host, f.path, st)
				continue
			}
			out = append(out, f)
			if ext := path.Ext(f.path); f.dest != "iframe" && f.dest != "document" && ext != ".js" && ext != ".css" {
				continue
			}
			for _, m := range pageRef.FindAllStringSubmatch(string(body), -1) {
				ref := m[1] + m[2] + m[3]
				if ref == "" || strings.Contains(ref, "://") || strings.HasPrefix(ref, "//") {
					continue
				}
				if !strings.HasPrefix(ref, "/") {
					ref = path.Join(path.Dir(f.path), ref)
				}
				dest, ok := dests[path.Ext(ref)]
				if seen[ref] || !ok {
					continue
				}
				seen[ref] = true
				queue = append(queue, pageFile{host: f.host, path: ref, dest: dest, sw: path.Base(ref) == "label-sw.js"})
			}
		}
		return out
	}
	label := func(role byte, i int) string { // ADR-0003 §3: [ar][a-z2-7]{20}
		return string(role) + strings.Repeat(string(rune('b'+i)), 20) + "." + top.Suffix
	}
	files := closure(pageFile{host: bundleHost(), path: "/", dest: "document"})
	dash := len(files)
	files = append(files, pageFile{host: bundleHost(), path: "/v1/me", dest: "empty"},
		pageFile{host: bundleHost(), path: "/v1/machines", dest: "empty"})
	for i := 0; i < 5; i++ {
		files = append(files, closure(pageFile{host: label('r', i), path: "/__bb/term", dest: "iframe"})...)
		// The start page, then the worker it registers, with its imports.
		files = append(files, closure(pageFile{host: label('a', i), path: "/__bb/start", dest: "iframe"})...)
		files = append(files, closure(pageFile{host: label('a', i), path: "/__bitbang__/label-sw.js", dest: "script", sw: true})...)
	}
	var socks []*Signal
	for i := 0; i < 8; i++ { // lem-control allows 8 per session (live.SocketsPerSession): one per dashboard tab
		s, resp, err := b.DialSignal(nil)
		if err != nil {
			st := 0
			if resp != nil {
				st = resp.StatusCode
			}
			if st == http.StatusTooManyRequests || st == http.StatusServiceUnavailable {
				t.Fatalf("signaling WebSocket %d refused by the terminator: %d", i, st)
			}
			t.Fatalf("signaling WebSocket %d: %d %v", i, st, err)
		}
		socks = append(socks, s)
	}
	defer func() {
		for _, s := range socks {
			s.Close()
		}
	}()
	var inflight, peak atomic.Int64
	for round := 1; round <= 2; round++ {
		statuses := map[int]int{}
		var mu sync.Mutex
		var bad []string
		var wg sync.WaitGroup
		for _, f := range files {
			wg.Add(1)
			go func() {
				defer wg.Done()
				n := inflight.Add(1)
				for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
				}
				st, _, err := get(f)
				inflight.Add(-1)
				mu.Lock()
				defer mu.Unlock()
				statuses[st]++
				if err != nil || st >= 400 {
					bad = append(bad, fmt.Sprintf("%s%s: %d %v", f.host, f.path, st, err))
				}
			}()
		}
		wg.Wait()
		t.Logf("round %d: %d requests (dashboard %d files, 10 frames, 2 API calls) over HTTP/2 to one address, %d WebSockets held; statuses %v",
			round, len(files), dash, len(socks), statuses)
		if statuses[http.StatusTooManyRequests] > 0 || statuses[http.StatusServiceUnavailable] > 0 {
			t.Fatalf("round %d: one person's page load was refused by the terminator: %d × 429, %d × 503 (%s)",
				round, statuses[http.StatusTooManyRequests], statuses[http.StatusServiceUnavailable], strings.Join(bad, "; "))
		}
		if len(bad) > 0 {
			t.Fatalf("round %d: %d failed: %s", round, len(bad), strings.Join(bad, "; "))
		}
	}
	t.Logf("at most %d requests in flight at once from this client", peak.Load())
	time.Sleep(20 * time.Second) // let the rate-limit bucket refill for what follows
}

// TestBundleHeaderTimeout: a client that sends its request headers slowly
// is cut off after client_header_timeout (10 s), not nginx's default 60 s.
func TestBundleHeaderTimeout(t *testing.T) {
	bundleOnly(t)
	tc := top.TLSConfig(t)
	tc.ServerName = bundleHost()
	c, err := tls.DialWithDialer(&net.Dialer{Timeout: 10 * time.Second}, "tcp", net.JoinHostPort(bundleHost(), "443"), tc)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	start := time.Now()
	if _, err := io.WriteString(c, "GET /v1/me HTTP/1.1\r\nHost: "+bundleHost()+"\r\nX-Slow: "); err != nil {
		t.Fatal(err)
	}
	_ = c.SetReadDeadline(time.Now().Add(20 * time.Second))
	_, err = io.Copy(io.Discard, c)
	if took := time.Since(start); err != nil || took > 15*time.Second {
		t.Fatalf("SECURE: a request whose headers never ended was held %s (err %v): client_header_timeout", took.Round(time.Second), err)
	}
}

// TestBundleRateLimit: the static paths are rate limited per address.
func TestBundleRateLimit(t *testing.T) {
	bundleOnly(t)
	c := bundleClient(t, false)
	var limited, ok atomic.Int64
	var wg sync.WaitGroup
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 150 && ctx.Err() == nil; i++ {
				req, _ := http.NewRequestWithContext(ctx, http.MethodGet, top.CP+"/", nil)
				resp, err := c.Do(req)
				if err != nil {
					continue
				}
				_, _ = io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
				if resp.StatusCode == http.StatusTooManyRequests {
					limited.Add(1)
				} else {
					ok.Add(1)
				}
			}
		}()
	}
	wg.Wait()
	if limited.Load() == 0 {
		t.Fatalf("SECURE: 1200 requests at once for the dashboard were never limited (%d answered)", ok.Load())
	}
	if ok.Load() < 600 {
		t.Errorf("the burst allowance is smaller than 600: %d answered before 429", ok.Load())
	}
	time.Sleep(25 * time.Second) // let the bucket refill for what follows
}

// ---- backup and restore (ADR-0006 §9.1) ----------------------------------------

type bundleWorld struct {
	AliceID  string            `json:"alice_id"`
	Session  string            `json:"session"`
	Machines map[string]string `json:"machines"`
}

func bundleWorldFile() string { return filepath.Join(top.Logs, "bundle-world.json") }

// TestBundleBeforeSnapshot: alice signs in (session S1, kept for later),
// both machines are enrolled, and the harness takes the snapshot. After
// it, S1 signs out and machine b is removed: what a restore from that
// snapshot must not bring back.
func TestBundleBeforeSnapshot(t *testing.T) {
	bundleOnly(t)
	setup(t)
	s1 := NewBrowser(t, top)
	s1.Login(alice)
	u, _ := url.Parse(top.CP)
	var session string
	for _, c := range s1.Jar.Cookies(u) {
		if c.Name == "__Host-lem_session" {
			session = c.Value
		}
	}
	if session == "" {
		t.Fatal("no session cookie")
	}
	w := bundleWorld{AliceID: world.aliceID, Session: session, Machines: world.machines}
	raw, _ := json.Marshal(w)
	if err := os.WriteFile(bundleWorldFile(), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	top.Ask(t, "bundle snapshot", 3*time.Minute)
	if st := s1.Logout(); st != http.StatusNoContent && st != http.StatusOK && st != http.StatusFound {
		t.Fatalf("sign-out: %d", st)
	}
	if st, code := aliceFor(t).API(http.MethodPost, "/v1/machines/"+url.PathEscape(world.machines["b"])+"/revoke", nil, "", nil); st != http.StatusNoContent {
		t.Fatalf("removing machine b: %d %s", st, code)
	}
	Eventually(t, time.Minute, "machine b listed as removed", func() bool {
		for _, m := range aliceFor(t).Machines() {
			if m.MachineID == world.machines["b"] {
				return m.Status == "revoked"
			}
		}
		return true
	})
}

// TestBundleRestored: after a restore from the snapshot (lem-restore),
// each of §9.1's steps is seen to have taken, and the data came back.
func TestBundleRestored(t *testing.T) {
	bundleOnly(t)
	raw, err := os.ReadFile(bundleWorldFile())
	if err != nil {
		t.Fatalf("precondition: %v (TestBundleBeforeSnapshot)", err)
	}
	var w bundleWorld
	if err := json.Unmarshal(raw, &w); err != nil {
		t.Fatal(err)
	}
	t.Run("sessions", func(t *testing.T) {
		s1 := NewBrowser(t, top)
		u, _ := url.Parse(top.CP)
		s1.Jar.SetCookies(u, []*http.Cookie{{Name: "__Host-lem_session", Value: w.Session, Path: "/", Secure: true}})
		if st, _ := s1.Me(); st != http.StatusUnauthorized {
			t.Fatalf("SECURE: a session signed out after the snapshot is live again after the restore: /v1/me %d (revoke-sessions --all)", st)
		}
	})
	b := NewBrowser(t, top)
	b.Login(alice)
	t.Run("data", func(t *testing.T) {
		_, me := b.Me()
		if me.User.ID != w.AliceID {
			t.Fatalf("alice is %s after the restore, %s before", me.User.ID, w.AliceID)
		}
		found := false
		for _, m := range b.Machines() {
			found = found || m.MachineID == w.Machines["a"]
		}
		if !found {
			t.Fatal("machine a is gone after the restore")
		}
	})
	t.Run("removed-machine", func(t *testing.T) {
		for _, m := range b.Machines() {
			if m.MachineID == w.Machines["b"] && m.Status != "revoked" {
				t.Fatalf("SECURE: machine b, removed after the snapshot, is %q after the restore (revoke-machine)", m.Status)
			}
		}
	})
	t.Run("epochs", func(t *testing.T) {
		Eventually(t, 2*time.Minute, "machine a online after the restore", func() bool {
			for _, m := range b.Machines() {
				if m.MachineID == w.Machines["a"] {
					return m.Online
				}
			}
			return false
		})
		sig := b.Signal()
		defer sig.Close()
		var lastErr error
		// The engine may take a few seconds to send its inventory again.
		deadline := time.Now().Add(90 * time.Second)
		for time.Now().Before(deadline) {
			// A name per attempt: machine a's terminals outlive the restores
			// (every run of this check, and an attempt whose result was lost,
			// leaves one holding its name), and the engine refuses a taken
			// name (name_taken), which is not what this check is about.
			r, st, code := sig.Operation(w.Machines["a"], TerminalCreate(w.Machines["a"], "restored-"+ULID()[20:]))
			if r != nil && r.State == "succeeded" && r.Target != nil {
				listed(t, b, w.Machines["a"], r.Target.ID)
				c, err := sig.Connect(w.Machines["a"], r.Target.ID, ConnOpts{Transport: "auto"})
				if err != nil {
					lastErr = err
					break
				}
				term, err := c.OpenTerminal(r.Target.ID, 80, 24)
				if err != nil {
					lastErr = err
					c.Close()
					break
				}
				_ = term.Type("echo restored-ok\r")
				_, err = term.Expect("restored-ok", 20*time.Second)
				c.Close()
				if err == nil {
					return
				}
				lastErr = err
				break
			}
			what := fmt.Sprintf("%+v", r)
			if r != nil && r.Error != nil {
				// The engine's code names the cause (not_found below the epoch).
				what = r.State + ", " + r.Error.Code + ": " + r.Error.Message
			}
			lastErr = fmt.Errorf("terminal.create: %s (%d %s)", what, st, code)
			time.Sleep(3 * time.Second)
		}
		t.Fatalf("SECURE: no terminal on machine a after the restore (the engine refuses permits below the epoch it has seen: raise-epochs): %v", lastErr)
	})
	t.Run("allowlist", func(t *testing.T) {
		c := NewBrowser(t, top)
		start := c.navigate(top.CP+"/auth/login?issuer="+url.QueryEscape(top.IdPSlug), "none")
		authz, _ := url.Parse(start.Header.Get("Location"))
		q := authz.Query()
		q.Set("login_hint", "carol")
		authz.RawQuery = q.Encode()
		cb := c.navigate(authz.String(), "cross-site").Header.Get("Location")
		if resp := c.navigate(cb, "cross-site"); resp.StatusCode != http.StatusForbidden {
			t.Fatalf("SECURE: carol signed in after the restore: %d", resp.StatusCode)
		}
	})
}
