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
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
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
func bundleHost() string { u, _ := url.Parse(top.CP); return u.Hostname() }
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

// TestBundleTLS: the terminator's certificate is the issued one, for the
// dashboard and the label wildcard; a name it does not serve gets no
// certificate at all; only TLS 1.2 and 1.3.
func TestBundleTLS(t *testing.T) {
	bundleOnly(t)
	addr := net.JoinHostPort(bundleHost(), "443")
	dial := func(name string, min, max uint16) (*tls.Conn, error) {
		tc := top.TLSConfig(t)
		tc.ServerName, tc.MinVersion, tc.MaxVersion = name, min, max
		d := &net.Dialer{Timeout: 10 * time.Second}
		return tls.DialWithDialer(d, "tcp", addr, tc)
	}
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
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), "Not invited yet") {
		t.Fatalf("SECURE: carol, whom nobody allowed, signed in: %d %.200s", resp.StatusCode, body)
	}
	if st, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("SECURE: a refused sign-in has a session: /v1/me %d", st)
	}
}

// TestBundleRelayDeniesInward: the production coturn configuration refuses
// relaying to private, loopback and link-local peers (the metadata service
// included), whatever credential is used; a peer it allows still works.
func TestBundleRelayDeniesInward(t *testing.T) {
	bundleOnly(t)
	c := selfMinted(t, "turn."+strings.TrimPrefix(bundleHost(), "app.")+":3478", "bundleprobezzzzz", 5*time.Minute)
	a, err := allocate(c)
	if err != nil {
		t.Fatalf("allocate: %v", err)
	}
	defer a.Release()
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
// past 90 s of silence (agents' control channels and signaling sockets).
func TestBundleTerminatorIdle(t *testing.T) {
	echoOnly(t)
	d := websocket.Dialer{TLSClientConfig: top.TLSConfig(t), HandshakeTimeout: 10 * time.Second}
	ws, resp, err := d.Dial("wss://"+bundleHost()+"/v1/signaling", http.Header{"Origin": {top.CP}})
	if err != nil {
		t.Fatalf("WebSocket upgrade through the terminator: %v (%v)", err, resp)
	}
	defer ws.Close()
	time.Sleep(95 * time.Second)
	if err := ws.WriteMessage(websocket.TextMessage, []byte("still-there")); err != nil {
		t.Fatalf("SECURE: a WebSocket idle for 95 s was closed (write): %v", err)
	}
	_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
	_, msg, err := ws.ReadMessage()
	if err != nil || string(msg) != "still-there" {
		t.Fatalf("SECURE: a WebSocket idle for 95 s was closed by the terminator: %v %q", err, msg)
	}
}

// TestBundleConnLimit: one address holds at most 64 requests at once
// (limit_conn): 80 WebSockets from here, through the terminator to the echo
// backend, some refused, most accepted.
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
			for i := 0; i < 80 && ctx.Err() == nil; i++ {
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
		t.Fatalf("SECURE: 640 requests at once for the dashboard were never limited (%d answered)", ok.Load())
	}
	if ok.Load() < 300 {
		t.Errorf("the burst allowance is smaller than 300: %d answered before 429", ok.Load())
	}
	time.Sleep(15 * time.Second) // let the bucket refill for what follows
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
		// The agent may take a few seconds to send its inventory again.
		deadline := time.Now().Add(90 * time.Second)
		for time.Now().Before(deadline) {
			r, st, code := sig.Operation(w.Machines["a"], TerminalCreate(w.Machines["a"], "restored"))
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
			lastErr = fmt.Errorf("terminal.create: %+v %d %s", r, st, code)
			time.Sleep(3 * time.Second)
		}
		t.Fatalf("SECURE: no terminal on machine a after the restore (the agent refuses permits below the epoch it has seen: raise-epochs): %v", lastErr)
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
