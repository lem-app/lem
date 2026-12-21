// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package push

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func unb64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := b64.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The example of RFC 8291, appendix A: the same keys and salt give the same bytes.
func TestSealMatchesTheStandardsExample(t *testing.T) {
	as, err := ecdh.P256().NewPrivateKey(unb64(t, "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"))
	if err != nil {
		t.Fatal(err)
	}
	ua, err := ecdh.P256().NewPublicKey(unb64(t, "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"))
	if err != nil {
		t.Fatal(err)
	}
	plain := []byte("When I grow up, I want to be a watermelon")
	got, err := seal(as, unb64(t, "DGv6ra1nlYgDCS1FRnbzlw"), ua, unb64(t, "BTBZMqHH6r4Tts7J_aSIgg"), plain, len(plain))
	if err != nil {
		t.Fatal(err)
	}
	const want = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6Tlz" +
		"AC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
	if b64.EncodeToString(got) != want {
		t.Fatalf("sealed\n%s\nwant\n%s", b64.EncodeToString(got), want)
	}
}

// open is the browser's side, written from the standard and not from seal.
func open(t *testing.T, ua *ecdh.PrivateKey, auth, msg []byte) []byte {
	t.Helper()
	salt, rs, n := msg[:16], binary.BigEndian.Uint32(msg[16:20]), int(msg[20])
	if rs != 4096 || n != 65 {
		t.Fatalf("header: record size %d, key of %d bytes", rs, n)
	}
	asPub, err := ecdh.P256().NewPublicKey(msg[21 : 21+n])
	if err != nil {
		t.Fatal(err)
	}
	shared, err := ua.ECDH(asPub)
	if err != nil {
		t.Fatal(err)
	}
	info := "WebPush: info\x00" + string(ua.PublicKey().Bytes()) + string(asPub.Bytes())
	ikm, _ := hkdf.Key(sha256.New, shared, auth, info, 32)
	cek, _ := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: aes128gcm\x00", 16)
	nonce, _ := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: nonce\x00", 12)
	block, _ := aes.NewCipher(cek)
	gcm, _ := cipher.NewGCM(block)
	rec, err := gcm.Open(nil, nonce, msg[21+n:], nil)
	if err != nil {
		t.Fatalf("the browser cannot open it: %v", err)
	}
	rec = bytes.TrimRight(rec, "\x00")
	if len(rec) == 0 || rec[len(rec)-1] != 2 {
		t.Fatalf("no last-record mark: %x", rec)
	}
	return rec[:len(rec)-1]
}

func browserKeys(t *testing.T) (*ecdh.PrivateKey, []byte) {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	_, _ = rand.Read(auth)
	return k, auth
}

func TestEveryMessageIsTheSameSize(t *testing.T) {
	ua, auth := browserKeys(t)
	var sizes []int
	for _, plain := range []string{"", "x", strings.Repeat("y", PlainSize)} {
		msg, err := Encrypt(rand.Reader, ua.PublicKey().Bytes(), auth, []byte(plain))
		if err != nil {
			t.Fatal(err)
		}
		if got := open(t, ua, auth, msg); string(got) != plain {
			t.Fatalf("opened %q, sealed %q", got, plain)
		}
		sizes = append(sizes, len(msg))
	}
	if sizes[0] != sizes[1] || sizes[1] != sizes[2] {
		t.Fatalf("sizes %v tell the texts apart", sizes)
	}
	if _, err := Encrypt(rand.Reader, ua.PublicKey().Bytes(), auth, make([]byte, PlainSize+1)); err == nil {
		t.Fatal("a message past the fixed size was sealed")
	}
	if _, err := Encrypt(rand.Reader, []byte{4, 1, 2}, auth, nil); err == nil {
		t.Fatal("a key that is no point was sealed to")
	}
}

// service is a push service of the test's, reached whatever host a request names: so the
// sender's own check of the host stays in force.
type service struct {
	srv *httptest.Server
	mu  sync.Mutex
	// Every address the sender asked to be connected to.
	dialed []string
}

func newService(t *testing.T, h http.Handler) *service {
	t.Helper()
	s := &service{srv: httptest.NewTLSServer(h)}
	t.Cleanup(s.srv.Close)
	return s
}

func (s *service) transport() http.RoundTripper {
	// The engine's own transport, with only where it connects changed.
	tr := dialer()
	tr.ForceAttemptHTTP2 = false
	tr.DialTLSContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		s.mu.Lock()
		s.dialed = append(s.dialed, addr)
		s.mu.Unlock()
		return (&tls.Dialer{Config: &tls.Config{InsecureSkipVerify: true}}).DialContext(ctx, network, s.srv.Listener.Addr().String())
	}
	return tr
}

// An answer whose header is past what the engine reads is no answer.
func TestAnAnswersHeaderIsBounded(t *testing.T) {
	big := 0
	svc := newService(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Fill", strings.Repeat("a", big))
		w.WriteHeader(http.StatusCreated)
	}))
	ua, auth := browserKeys(t)
	s := newSender(svc.transport())
	sub := Subscription{Endpoint: "https://web.push.apple.com/a", P256DH: ua.PublicKey().Bytes(), Auth: auth}
	if res, status := s.send(context.Background(), sub, "vapid t=a.b.c, k=k", []byte("{}"), time.Hour); res != Delivered {
		t.Fatalf("a small answer: %v %d", res, status)
	}
	big = 64 << 10
	if res, status := s.send(context.Background(), sub, "vapid t=a.b.c, k=k", []byte("{}"), time.Hour); res != Failed || status != 0 {
		t.Fatalf("an answer with a 64 KiB header: %v %d", res, status)
	}
}

func TestSendFollowsNoRedirect(t *testing.T) {
	var hits []string
	svc := newService(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits = append(hits, r.Host+r.URL.Path)
		if r.URL.Path == "/first" {
			w.Header().Set("Location", "https://metadata.internal/latest/credentials")
			w.WriteHeader(http.StatusTemporaryRedirect)
		}
	}))
	ua, auth := browserKeys(t)
	s := newSender(svc.transport())
	res, status := s.send(context.Background(), Subscription{Endpoint: "https://web.push.apple.com/first", P256DH: ua.PublicKey().Bytes(), Auth: auth}, "vapid t=a.b.c, k=k", []byte("{}"), time.Hour)
	if res != Failed || status != http.StatusTemporaryRedirect {
		t.Fatalf("a redirect answered %v %d", res, status)
	}
	if len(hits) != 1 || len(svc.dialed) != 1 || svc.dialed[0] != "web.push.apple.com:443" {
		t.Fatalf("requests %v, connections to %v: the redirect was followed", hits, svc.dialed)
	}
}

func TestSendCallsOnlyAKnownService(t *testing.T) {
	svc := newService(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusCreated) }))
	ua, auth := browserKeys(t)
	s := newSender(svc.transport())
	// As if a row held an address the rule of today refuses.
	for _, endpoint := range []string{"https://metadata.internal/latest", "https://203.0.113.7/a", "http://web.push.apple.com/a",
		"https://api.push.apple.com/a"} {
		if res, _ := s.send(context.Background(), Subscription{Endpoint: endpoint, P256DH: ua.PublicKey().Bytes(), Auth: auth}, "vapid t=a.b.c, k=k", nil, time.Hour); res != Gone {
			t.Errorf("%s: %v", endpoint, res)
		}
	}
	if len(svc.dialed) != 0 {
		t.Fatalf("connected to %v", svc.dialed)
	}
	if res, status := s.send(context.Background(), Subscription{Endpoint: "https://web.push.apple.com/a", P256DH: ua.PublicKey().Bytes(), Auth: auth}, "vapid t=a.b.c, k=k", nil, time.Hour); res != Delivered || status != 201 {
		t.Fatalf("a known service: %v %d", res, status)
	}
}

func TestSendIsBoundedInTime(t *testing.T) {
	release := make(chan struct{})
	svc := newService(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-release }))
	defer close(release)
	ua, auth := browserKeys(t)
	s := newSender(svc.transport())
	s.timeout = 200 * time.Millisecond
	start := time.Now()
	if res, _ := s.send(context.Background(), Subscription{Endpoint: "https://web.push.apple.com/a", P256DH: ua.PublicKey().Bytes(), Auth: auth}, "vapid t=a.b.c, k=k", nil, time.Hour); res != Failed {
		t.Fatalf("a service that never answers: %v", res)
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("waited %v", took)
	}
}

func TestSendReadsWhatTheServiceSaysOfTheSubscription(t *testing.T) {
	for status, want := range map[int]Result{201: Delivered, 200: Delivered, 404: Gone, 410: Gone, 400: Failed, 403: Failed, 413: Failed, 429: Failed, 500: Failed} {
		svc := newService(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
			// More than the sender has any use for.
			_, _ = w.Write(bytes.Repeat([]byte("x"), 1<<20))
		}))
		ua, auth := browserKeys(t)
		s := newSender(svc.transport())
		if res, got := s.send(context.Background(), Subscription{Endpoint: "https://web.push.apple.com/a", P256DH: ua.PublicKey().Bytes(), Auth: auth}, "vapid t=a.b.c, k=k", nil, time.Hour); res != want || got != status {
			t.Errorf("%d: %v %d, want %v", status, res, got, want)
		}
	}
}

func TestCheckEndpoint(t *testing.T) {
	if err := CheckEndpoint("https://web.push.apple.com/QGuQyavXutnMH9FwMSjWslCzIrgJUYo0ET0eUQVxTW2A"); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		"",
		"http://web.push.apple.com/a",
		"https://web.push.apple.com",
		"https://web.push.apple.com/",
		"https://web.push.apple.com:8443/a",
		"https://web.push.apple.com:443/a",
		"https://web.push.apple.com@203.0.113.7/a",
		"https://user:pw@web.push.apple.com/a",
		"https://203.0.113.7/a",
		"https://169.254.169.254/latest/meta-data",
		"https://[::1]/a",
		"https://localhost/a",
		"https://router.lan/a",
		// The push service's one host: no other name of the same company's.
		"https://api.push.apple.com/3/device/abc",
		"https://api.sandbox.push.apple.com/3/device/abc",
		"https://x.web.push.apple.com/a",
		"https://push.apple.com/a",
		"https://evilweb.push.apple.com/a",
		"https://web.push.apple.com.evil.example/a",
		"https://WEB.PUSH.APPLE.COM/a",
		"https://web.push.apple.com./a",
		"https://web.push.apple.com/a?to=https://evil.example",
		"https://web.push.apple.com/a#x",
		"https://web.push.apple.com\\@evil.example/a",
		"https://evil.example/web.push.apple.com/a",
		"https://evil.example#web.push.apple.com/a",
		"//web.push.apple.com/a",
		"web.push.apple.com/a",
		"file:///etc/passwd",
		"https://web.push.apple.com/" + strings.Repeat("a", MaxEndpoint),
	} {
		if CheckEndpoint(bad) == nil {
			t.Errorf("%q is taken as an endpoint", bad)
		}
	}
}

// Two seals of one message to one browser share nothing a watcher could match: a new key and a
// new salt each time.
func TestTwoSealsOfOneMessageDiffer(t *testing.T) {
	ua, auth := browserKeys(t)
	one, err1 := Encrypt(rand.Reader, ua.PublicKey().Bytes(), auth, []byte("x"))
	two, err2 := Encrypt(rand.Reader, ua.PublicKey().Bytes(), auth, []byte("x"))
	if err1 != nil || err2 != nil {
		t.Fatal(err1, err2)
	}
	if bytes.Equal(one[:16], two[:16]) || bytes.Equal(one[21:86], two[21:86]) || bytes.Equal(one[86:], two[86:]) {
		t.Fatal("two seals share a salt, a key or a ciphertext")
	}
}

// The transport the engine really uses takes no proxy from the environment: a proxy would be
// handed every endpoint, and could be anyone's.
func TestTheRealTransportUsesNoProxy(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://proxy.evil.example:3128")
	t.Setenv("https_proxy", "http://proxy.evil.example:3128")
	tr, ok := newSender(nil).client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("the transport is %T", newSender(nil).client.Transport)
	}
	if tr.Proxy != nil {
		req, _ := http.NewRequest(http.MethodPost, "https://web.push.apple.com/a", nil)
		u, err := tr.Proxy(req)
		t.Fatalf("a proxy is asked for: %v %v", u, err)
	}
}

func b64std(b []byte) string { return base64.StdEncoding.EncodeToString(b) }
