// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build e2e

package probe

// Run only when LEM_E2E_BUNDLE is set (scripts/bundle-test.sh). Each security check
// is named so the bundle test can plant its defect and see that one check fail.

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

func bundleHost() string  { u, _ := url.Parse(top.CP); return u.Hostname() }
func bundleLabel() string { return "aaaaaaaaaaaaaaaaaaaaa." + top.Suffix }

// Trusts the run's CA and follows no redirect.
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

func bundleTURN() string { return "turn." + strings.TrimPrefix(bundleHost(), "app.") }

func TestBundleTLS(t *testing.T) {
	bundleOnly(t)
	addr := net.JoinHostPort(bundleHost(), "443")
	// Go ignores the curves' order and sends one key share, for the first of its own
	// order that is listed.
	dialTo := func(host, name string, min, max uint16, curves ...tls.CurveID) (*tls.Conn, error) {
		tc := top.TLSConfig(t)
		tc.ServerName, tc.MinVersion, tc.MaxVersion = name, min, max
		tc.CurvePreferences = curves
		d := &net.Dialer{Timeout: 10 * time.Second}
		return tls.DialWithDialer(d, "tcp", net.JoinHostPort(host, "443"), tc)
	}
	dial := func(name string, min, max uint16) (*tls.Conn, error) { return dialTo(bundleHost(), name, min, max) }
	type endpoint struct{ host, name string }
	app, label, turn := endpoint{bundleHost(), bundleHost()}, endpoint{bundleHost(), bundleLabel()}, endpoint{bundleTURN(), bundleTURN()}
	t.Run("issued-certificate", func(t *testing.T) {
		for _, name := range []string{bundleHost(), bundleLabel()} {
			c, err := dial(name, tls.VersionTLS12, 0)
			if err != nil {
				t.Fatalf("TLS to %s: %v", name, err)
			}
			leaf := c.ConnectionState().PeerCertificates[0]
			if err := leaf.VerifyHostname(name); err != nil {
				t.Errorf("%s: %v", name, err)
			}
			if !strings.Contains(leaf.Issuer.String(), "Pebble") {
				t.Errorf("%s's certificate is not the one lego obtained from the ACME server: issuer %s", name, leaf.Issuer)
			}
			c.Close()
		}
	})
	t.Run("reject-unknown-name", func(t *testing.T) {
		// Without ssl_reject_handshake nginx would hand the dashboard's certificate to
		// whoever asks for another name.
		tc := &tls.Config{ServerName: "nobody-serves-this." + strings.TrimPrefix(bundleHost(), "app."),
			InsecureSkipVerify: true, MinVersion: tls.VersionTLS12} // the point is to see what is presented
		c, err := tls.DialWithDialer(&net.Dialer{Timeout: 10 * time.Second}, "tcp", addr, tc)
		if err == nil {
			cn := c.ConnectionState().PeerCertificates[0].Subject
			c.Close()
			t.Fatalf("a name nginx does not serve got a handshake (certificate %s): ssl_reject_handshake is missing", cn)
		}
	})
	// Hybrid: nginx's ssl_ecdh_curve first tuple; coturn's OpenSSL default list.
	hybrid := func(t *testing.T, e endpoint) {
		c, err := dialTo(e.host, e.name, tls.VersionTLS12, 0)
		if err != nil {
			t.Fatalf("TLS to %s: %v", e.name, err)
		}
		defer c.Close()
		cs := c.ConnectionState()
		if cs.Version != tls.VersionTLS13 || cs.CurveID != tls.X25519MLKEM768 {
			t.Errorf("%s negotiated %s with %s; want TLS 1.3 with X25519MLKEM768, the post-quantum hybrid",
				e.name, tls.VersionName(cs.Version), cs.CurveID)
		}
	}
	t.Run("hybrid", func(t *testing.T) { hybrid(t, app); hybrid(t, label) })
	t.Run("hybrid-turn", func(t *testing.T) { hybrid(t, turn) })
	// nginx gives P-384 by a HelloRetryRequest though the key share is X25519 or
	// P-256; coturn sets no preference, so its result is only logged.
	t.Run("classical-p384", func(t *testing.T) {
		// Go 1.27.5 puts P-384 first and would send its key share, and then a server
		// that only follows the client's share gives P-384 too. This is Go's setting
		// for the earlier order; an older Go ignores it.
		t.Setenv("GODEBUG", "tlsdemote256ecc=0")
		for _, curves := range [][]tls.CurveID{
			{tls.X25519, tls.CurveP256, tls.CurveP384}, // an X25519 key share
			{tls.CurveP256, tls.CurveP384},             // a P-256 key share
		} {
			for _, e := range []endpoint{app, label} {
				c, err := dialTo(e.host, e.name, tls.VersionTLS13, 0, curves...)
				if err != nil {
					t.Fatalf("TLS 1.3 to %s offering %v: %v", e.name, curves, err)
				}
				cs := c.ConnectionState()
				if cs.CurveID != tls.CurveP384 {
					t.Errorf("%s: a classical client offering %v got %s; want P-384 (ssl_ecdh_curve's second tuple)", e.name, curves, cs.CurveID)
				} else if !cs.HelloRetryRequest {
					t.Errorf("%s: a classical client offering %v got P-384 without a HelloRetryRequest: it sent a P-384 key share, so this shows no preference of the server's", e.name, curves)
				}
				c.Close()
			}
		}
		if c, err := dialTo(turn.host, turn.name, tls.VersionTLS13, 0, tls.X25519, tls.CurveP256, tls.CurveP384); err == nil {
			t.Logf("coturn: a classical client offering X25519, P-256 and P-384 (an X25519 key share) gets %s", c.ConnectionState().CurveID)
			c.Close()
		}
	})
	// coturn in its own subtest, so the key type plant shows coturn took the renewed
	// certificate (SIGUSR2), not only nginx.
	keyType := func(t *testing.T, e endpoint) {
		c, err := dialTo(e.host, e.name, tls.VersionTLS12, 0)
		if err != nil {
			t.Fatalf("TLS to %s: %v", e.name, err)
		}
		leaf := c.ConnectionState().PeerCertificates[0]
		c.Close()
		k, ok := leaf.PublicKey.(*ecdsa.PublicKey)
		if !ok || k.Curve != elliptic.P384() {
			desc := fmt.Sprintf("%T", leaf.PublicKey)
			if ok {
				desc = "ECDSA " + k.Curve.Params().Name
			}
			t.Errorf("%s's certificate key is %s; want ECDSA P-384 (LEGO_KEY_TYPE EC384)", e.name, desc)
		}
	}
	t.Run("key-type", func(t *testing.T) { keyType(t, app); keyType(t, label) })
	t.Run("key-type-turn", func(t *testing.T) { keyType(t, turn) })
	// 1.2 stays for Route 53's HTTPS check.
	t.Run("protocols", func(t *testing.T) {
		if c, err := dial(bundleHost(), tls.VersionTLS10, tls.VersionTLS11); err == nil {
			c.Close()
			t.Fatal("TLS 1.1 was accepted")
		}
		for _, v := range []uint16{tls.VersionTLS12, tls.VersionTLS13} {
			c, err := dial(bundleHost(), v, v)
			if err != nil {
				t.Fatalf("TLS %x: %v", v, err)
			}
			c.Close()
		}
	})
	// 1.2 on coturn is a compatibility pin, not a control.
	t.Run("protocols-turn", func(t *testing.T) {
		if c, err := dialTo(turn.host, turn.name, tls.VersionTLS10, tls.VersionTLS11); err == nil {
			v := c.ConnectionState().Version
			c.Close()
			t.Fatalf("turns: accepted %s; want TLS 1.2 or later", tls.VersionName(v))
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

func TestBundleHeaders(t *testing.T) {
	bundleOnly(t)
	c := bundleClient(t, false)
	const hsts = "max-age=31536000"
	t.Run("hsts-app", func(t *testing.T) {
		resp, _ := bundleGet(t, c, top.CP+"/", "", nil)
		if got := resp.Header.Get("Strict-Transport-Security"); got != hsts {
			t.Fatalf("the dashboard's HSTS is %q, want %q (no includeSubDomains, no preload)", got, hsts)
		}
	})
	t.Run("hsts-label", func(t *testing.T) {
		resp, _ := bundleGet(t, c, "https://"+bundleLabel()+"/", "", nil)
		if got := resp.Header.Get("Strict-Transport-Security"); got != hsts {
			t.Fatalf("a label host's HSTS is %q, want %q", got, hsts)
		}
	})
	t.Run("cp-headers-unchanged", func(t *testing.T) {
		resp, body := bundleGet(t, c, top.CP+"/", "", nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "<html") {
			t.Fatalf("the dashboard does not load through the terminator: %d %.200s", resp.StatusCode, body)
		}
		if resp.Header.Get("Content-Security-Policy") == "" {
			t.Errorf("the dashboard's Content-Security-Policy did not come through")
		}
		if v := resp.Header.Get("X-Frame-Options"); v != "" {
			t.Errorf("the terminator added X-Frame-Options %q (frame-ancestors only)", v)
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
			t.Fatalf("port 80 answered a host other than the dashboard's: %d", resp.StatusCode)
		}
	})
	// nginx's own 403 from anywhere but LEM_TURN_REPORT_FROM; without the restriction
	// the CP would answer (not_found, with no allowance).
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
			t.Fatalf("the relay report path from the probe's address: %d %.200s, want nginx's 403", resp.StatusCode, body)
		}
	})
	// The bundle test greps nginx's access log for this mark.
	t.Run("query-mark", func(t *testing.T) {
		bundleGet(t, c, top.CP+"/auth/callback/"+top.IdPSlug+"?code=LEMQUERYMARK&state=LEMQUERYMARK", "", nil)
	})
	// And both its logs for this one: an app's address opened outside the dashboard, on the app's
	// host, its tab's and port 80, and in a request nginx writes an error line about (a body over
	// client_max_body_size).
	t.Run("path-mark", func(t *testing.T) {
		const mark = "/LEMPATHMARK/x?token=LEMPATHMARK"
		app := bundleLabel()
		for _, host := range []string{app, "t" + app[1:]} {
			bundleGet(t, c, "https://"+host+mark, "", nil)
		}
		req, _ := http.NewRequest(http.MethodPost, "https://"+app+mark, strings.NewReader(strings.Repeat("x", 2<<20)))
		if resp, err := c.Do(req); err == nil {
			resp.Body.Close()
			if resp.StatusCode != http.StatusRequestEntityTooLarge {
				t.Errorf("precondition: a 2 MB body got %d, not nginx's 413 and its error line", resp.StatusCode)
			}
		}
		plain, _ := http.NewRequest(http.MethodGet, "http://"+bundleHost()+mark, nil)
		plain.Host = app
		if resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(plain); err == nil {
			resp.Body.Close()
		}
	})
}

// LEM_E2E_HEALTHZ says what to expect (200, or 503 while the self-check warns).
func TestBundleHealthz(t *testing.T) {
	bundleOnly(t)
	want := os.Getenv("LEM_E2E_HEALTHZ")
	if want == "" {
		t.Skip("LEM_E2E_HEALTHZ not set")
	}
	resp, body := bundleGet(t, bundleClient(t, false), top.CP+"/healthz", "", nil)
	if fmt.Sprint(resp.StatusCode) != want {
		t.Fatalf("/healthz %d (%q), want %s", resp.StatusCode, body, want)
	}
}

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
		t.Fatalf("carol, whom nobody allowed, signed in: %d %.200s", resp.StatusCode, body)
	}
	if st, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("a refused sign-in has a session: /v1/me %d", st)
	}
}

// Refused whatever credential is used, the metadata service included.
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
				t.Errorf("a relay to %s was permitted (err %v)", peer, err)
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
	// Outside the allowed /24: coturn grants the permission on the address alone (no
	// route exists). denied-peer-ip=::-::ffff:ffff once refused every IPv4 peer here.
	t.Run("public-peer", func(t *testing.T) {
		if _, err := a.relay.WriteTo([]byte("x"), &net.UDPAddr{IP: net.IPv4(1, 1, 1, 1), Port: 9}); err != nil {
			t.Errorf("a relay to the public peer 1.1.1.1 was refused: %v", err)
		}
	})
}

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

func myIP(t *testing.T) string {
	c, err := net.Dial("udp4", net.JoinHostPort(bundleHost(), "443"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).IP.String()
}

func TestBundleTerminator(t *testing.T) {
	echoOnly(t)
	h1 := bundleClient(t, false)
	t.Run("host-verbatim", func(t *testing.T) {
		_, r := echoGet(t, h1, top.CP+"/v1/x", bundleHost()+":443", nil)
		if r.Host != bundleHost()+":443" {
			t.Fatalf("the backend got Host %q for %q: the terminator rewrote it ($host instead of $http_host)", r.Host, bundleHost()+":443")
		}
	})
	t.Run("x-real-ip", func(t *testing.T) {
		_, r := echoGet(t, h1, top.CP+"/v1/x", "", http.Header{"X-Real-Ip": {"203.0.113.9"}, "X-Forwarded-For": {"203.0.113.10"}})
		if got := r.Headers["X-Real-Ip"]; len(got) != 1 || got[0] != myIP(t) {
			t.Fatalf("the backend got X-Real-IP %q, want the peer's %s (a client-chosen one reaches the CP's rate limits)", got, myIP(t))
		}
		if got := r.Headers["X-Forwarded-For"]; len(got) != 0 {
			t.Errorf("X-Forwarded-For %q passed on", got)
		}
	})
	t.Run("cookie-label-stripped", func(t *testing.T) {
		_, r := echoGet(t, h1, "https://"+bundleLabel()+"/x", "", http.Header{"Cookie": {"__Host-lem_session=s; other=1"}})
		if r.CookieLen != 0 {
			t.Fatalf("a label host passed a %d-byte Cookie to the CP", r.CookieLen)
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
				t.Fatalf("a %d-byte Cookie over HTTP/%d: %d, %d bytes reached the CP",
					len(big), resp.ProtoMajor, resp.StatusCode, r.CookieLen)
			}
		})
		// Nearly the 1 MB lem-control accepts, on two lines: large_client_header_buffers
		// 2 1m must still pass.
		t.Run(strings.Replace(name, "cookie", "headers", 1), func(t *testing.T) {
			pad := strings.Repeat("p", 300<<10)
			resp, r := echoGet(t, bundleClient(t, h2), top.CP+"/v1/x", "", http.Header{"Cookie": {big}, "X-Lem-Pad": {pad}})
			if (resp.ProtoMajor == 2) != h2 {
				t.Fatalf("spoke HTTP/%d", resp.ProtoMajor)
			}
			if resp.StatusCode != http.StatusOK || r.CookieLen != len(big) || len(r.Headers["X-Lem-Pad"]) != 1 ||
				len(r.Headers["X-Lem-Pad"][0]) != len(pad) {
				t.Fatalf("%d bytes of headers (a %d-byte Cookie and a %d-byte header) over HTTP/%d: %d, the Cookie %d bytes",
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
				t.Errorf("%s reached the CP as %q, sent %q", k, got, v)
			}
		}
		if got := r.Headers["Origin"]; len(got) != 0 {
			t.Errorf("the terminator added Origin %q to a request that had none", got)
		}
	})
}

// A read is pending throughout, so a terminator that closes earlier (nginx's
// default proxy_read_timeout, 60 s) fails the test then, not at 95 s.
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
		t.Fatalf("a WebSocket idle for %s was closed by the terminator: %v %q", time.Since(start).Round(time.Second), r.err, r.msg)
	case <-time.After(95 * time.Second):
	}
	if err := ws.WriteMessage(websocket.TextMessage, []byte("still-there")); err != nil {
		t.Fatalf("a WebSocket idle for 95 s was closed (write): %v", err)
	}
	select {
	case r := <-got:
		if r.err != nil || string(r.msg) != "still-there" {
			t.Fatalf("a WebSocket idle for 95 s was closed by the terminator: %v %q", r.err, r.msg)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("a WebSocket idle for 95 s answered nothing within 10 s")
	}
}

// limit_conn lem_h1 allows 64: of 80 WebSockets some are refused, most accepted.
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
		t.Fatalf("80 requests at once from one address were all accepted (limit_conn)")
	}
	if len(open) < 60 {
		t.Errorf("only %d of 80 accepted: the limit is below 64", len(open))
	}
	time.Sleep(2 * time.Second)
}

// The request's Host as :authority, as a browser coalescing label hosts onto the
// dashboard's connection. Past 128 streams this may open a second connection: more
// at once than a browser, never less.
func h2Transport(t *testing.T) *http.Transport {
	t.Helper()
	tr := &http.Transport{TLSClientConfig: top.TLSConfig(t), ForceAttemptHTTP2: true, MaxIdleConnsPerHost: 8}
	t.Cleanup(tr.CloseIdleConnections)
	return tr
}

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

// limit_conn lem_h2 allows 512; /__echo_hold answers after 8 s. /v1/ has no rate
// limit, so a 429 is limit_conn's.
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
		t.Fatalf("640 HTTP/2 requests at once from one address were all accepted (limit_conn lem_h2)")
	}
	if ok.Load() < 500 {
		t.Errorf("only %d of 640 accepted: the HTTP/2 limit is below 512", ok.Load())
	}
}

var pageRef = regexp.MustCompile(`(?:src|href)="([^"#?]+)"|(?:from|import)\s*\(?\s*["']([^"'?#]+)["']|url\(\s*["']?([^"')?#]+)["']?\s*\)`)

type pageFile struct {
	host, path, dest string
	sw               bool
}

// What deploy/nginx/templates/lem.conf.template allows one address: limit_req lem_static's burst and
// rate, and limit_conn lem_h2.
const (
	staticBurst  = 600
	staticRate   = 30
	h2InFlight   = 512
	termFilesMax = 19
)

// Both limits answer 429 alike, so which one it was is told from what was asked: sent requests in
// took, at most peak of them at once.
func refusedBy(sent int, took time.Duration, peak int64) string {
	allowed := staticBurst + int(staticRate*took.Seconds())
	asked := fmt.Sprintf("%d requests in %s against %d allowed (limit_req lem_static: burst %d and %d a second), at most %d at once against %d (limit_conn lem_h2)",
		sent, took.Round(time.Millisecond), allowed, staticBurst, staticRate, peak, h2InFlight)
	switch {
	case sent > allowed && peak <= h2InFlight:
		return "the rate limit, limit_req: " + asked
	case sent <= allowed && peak > h2InFlight:
		return "the limit on requests at once, limit_conn: " + asked
	case sent <= allowed:
		return "neither limit as the template has it, so one is set lower: " + asked
	}
	return "either limit, both passed: " + asked
}

// Ten frames restored then reloaded from one address, over HTTP/2 with each host as
// :authority, plus eight signaling WebSockets held throughout. No 429 or 503:
// limit_conn counts every HTTP/2 request.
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
			hdr.Set(UserHeader, b.UserID)
		}
		return h2Get(t, tr, f.host, f.path, hdr)
	}
	// Discovered once, one request at a time: only what answered 200 is loaded in the
	// rounds, since minified strings can merely look like paths.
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
	label := func(role byte, i int) string { // [ar][a-z2-7]{20}
		return string(role) + strings.Repeat(string(rune('b'+i)), 20) + "." + top.Suffix
	}
	files := closure(pageFile{host: bundleHost(), path: "/", dest: "document"})
	dash := len(files)
	files = append(files, pageFile{host: bundleHost(), path: "/v1/me", dest: "empty"},
		pageFile{host: bundleHost(), path: "/v1/machines", dest: "empty"})
	for i := 0; i < 5; i++ {
		term := closure(pageFile{host: label('r', i), path: "/__bb/term", dest: "iframe"})
		if len(term) > termFilesMax {
			var names []string
			for _, f := range term {
				names = append(names, f.path)
			}
			t.Fatalf("a terminal's page names %d files, %d allowed: each is a request a pane against one address's limit. Is it served joined (web/dashboard/term-page.ts)?\n%s",
				len(term), termFilesMax, strings.Join(names, "\n"))
		}
		files = append(files, term...)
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
	// The discovery above asked for each file once already, which no browser does beside its own
	// page load: the rate limit's bucket is given the time to forget it, at 30 requests a second.
	time.Sleep(time.Duration(len(files)/30+2) * time.Second)
	var inflight, peak atomic.Int64
	start := time.Now()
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
		took := time.Since(start)
		t.Logf("round %d: %d requests (dashboard %d files, 10 frames, 2 API calls) over HTTP/2 to one address, %d WebSockets held; statuses %v; %s since the first",
			round, len(files), dash, len(socks), statuses, took.Round(time.Millisecond))
		if statuses[http.StatusTooManyRequests] > 0 || statuses[http.StatusServiceUnavailable] > 0 {
			t.Fatalf("round %d: one person's page load was refused by the terminator: %d × 429, %d × 503, by %s (%s)",
				round, statuses[http.StatusTooManyRequests], statuses[http.StatusServiceUnavailable],
				refusedBy(round*len(files), took, peak.Load()), strings.Join(bad, "; "))
		}
		if len(bad) > 0 {
			t.Fatalf("round %d: %d failed: %s", round, len(bad), strings.Join(bad, "; "))
		}
	}
	t.Logf("at most %d requests in flight at once from this client", peak.Load())
	time.Sleep(20 * time.Second) // let the rate-limit bucket refill for what follows
}

// client_header_timeout is 10 s, not nginx's default 60 s.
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
		t.Fatalf("a request whose headers never ended was held %s (err %v): client_header_timeout", took.Round(time.Second), err)
	}
}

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
		t.Fatalf("1200 requests at once for the dashboard were never limited (%d answered)", ok.Load())
	}
	if ok.Load() < 600 {
		t.Errorf("the burst allowance is smaller than 600: %d answered before 429", ok.Load())
	}
	time.Sleep(25 * time.Second) // let the bucket refill for what follows
}

type bundleWorld struct {
	AliceID  string            `json:"alice_id"`
	Session  string            `json:"session"`
	Machines map[string]string `json:"machines"`
}

func bundleWorldFile() string { return filepath.Join(top.Logs, "bundle-world.json") }

// After the snapshot S1 signs out and machine b is removed: what a restore must
// not bring back.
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
	owner := aliceFor(t)
	owner.StepUp()
	if st, code := owner.API(http.MethodPost, "/v1/machines/"+url.PathEscape(world.machines["b"])+"/revoke", nil, "", nil); st != http.StatusNoContent {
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
			t.Fatalf("a session signed out after the snapshot is live again after the restore: /v1/me %d (revoke-sessions --all)", st)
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
				t.Fatalf("machine b, removed after the snapshot, is %q after the restore (revoke-machine)", m.Status)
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
			// A fresh name per attempt: earlier runs' terminals outlive restores and the engine
			// refuses a taken name, which is not what this check is about.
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
				what = r.State + ", " + r.Error.Code + ": " + r.Error.Message
			}
			lastErr = fmt.Errorf("terminal.create: %s (%d %s)", what, st, code)
			time.Sleep(3 * time.Second)
		}
		t.Fatalf("no terminal on machine a after the restore (the engine refuses permits below the epoch it has seen: raise-epochs): %v", lastErr)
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
			t.Fatalf("carol signed in after the restore: %d", resp.StatusCode)
		}
	})
}
