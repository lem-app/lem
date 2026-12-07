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

package enroll

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/enroll/expect"
	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// fakeCP is the control plane's enrollment endpoints, built from the wire
// types. It verifies the confirm signature over M_confirm rebuilt from its
// own rows, as the real CP must.
type fakeCP struct {
	t   *testing.T
	srv *httptest.Server

	mu         sync.Mutex
	origin     string
	devicePub  []byte
	challenge  []byte
	pending    int // exchanges answered authorization_pending before approval
	slowDowns  int // of those, how many say slow_down
	exchanges  int
	approver   wire.Approver
	tenant     wire.Tenant
	owner      string
	ownerReply *wire.Principal // overrides the confirm response's owner
	rawExch    []byte          // overrides the exchange body
	confirms   []wire.EnrollmentConfirmRequest
	sigOK      []bool
	starts     int

	verifyURI      string // overrides the verification URI
	expiresIn      int    // overrides expires_in
	exchID         string // overrides the exchange's enrollment_id
	denyAt         int    // this exchange answers access_denied
	replaces       string // the exchange's replaces_machine_id
	confirmKV      uint32 // overrides the confirm response's key_version
	confirmMachine string // overrides its machine_id
}

func newFakeCP(t *testing.T) *fakeCP {
	f := &fakeCP{
		t:        t,
		approver: wire.Approver{Name: "Alice", Email: "alice@example.com", EmailVerified: true, Issuer: "https://accounts.google.com"},
		tenant:   wire.Tenant{ID: "t_alice", Name: "Alice"},
		owner:    "u_alice",
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/enrollments", f.start)
	mux.HandleFunc("POST /v1/enrollments/exchange", f.exchange)
	mux.HandleFunc("POST /v1/enrollments/confirm", f.confirm)
	f.srv = httptest.NewTLSServer(mux)
	t.Cleanup(f.srv.Close)
	f.origin = f.srv.URL
	return f
}

func (f *fakeCP) write(w http.ResponseWriter, status int, v any) {
	b, err := wire.Encode(wire.ChanHTTP, v)
	if err != nil {
		f.t.Errorf("fake CP: %v", err)
	}
	w.WriteHeader(status)
	_, _ = w.Write(b)
}

func (f *fakeCP) problem(w http.ResponseWriter, code string) {
	p, _ := wire.NewProblem(code)
	f.write(w, p.Status, p)
}

func (f *fakeCP) start(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	v, err := wire.Decode(wire.ChanHTTP, "enrollment.start.request", body)
	if err != nil {
		f.problem(w, "bad_request")
		return
	}
	pub, _ := protocol.DecodeBase64URL(v.(*wire.EnrollmentStartRequest).DevicePub)
	if protocol.ValidatePublicKey(pub) != nil {
		f.problem(w, "bad_request")
		return
	}
	f.mu.Lock()
	f.starts++
	f.devicePub, f.challenge = pub, bytes.Repeat([]byte{7}, 32)
	f.mu.Unlock()
	uri, exp := f.origin+"/enroll", 600
	if f.verifyURI != "" {
		uri = f.verifyURI
	}
	if f.expiresIn != 0 {
		exp = f.expiresIn
	}
	f.write(w, http.StatusCreated, wire.EnrollmentStartResponse{
		EnrollmentID: "enr_1", DeviceCode: protocol.EncodeBase64URL(bytes.Repeat([]byte{1}, 32)),
		UserCode: "BCDFGHJK", VerificationURI: uri,
		EnrollChallenge: protocol.EncodeBase64URL(f.challenge), ExpiresIn: exp, Interval: 1,
	})
}

func (f *fakeCP) exchange(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.exchanges++
	n := f.exchanges
	f.mu.Unlock()
	if n == f.denyAt {
		f.problem(w, "access_denied")
		return
	}
	if n <= f.slowDowns {
		f.problem(w, "slow_down")
		return
	}
	if n <= f.pending {
		f.problem(w, "authorization_pending")
		return
	}
	if f.rawExch != nil {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(f.rawExch)
		return
	}
	id := "enr_1"
	if f.exchID != "" {
		id = f.exchID
	}
	f.write(w, http.StatusOK, wire.EnrollmentExchangeResponse{
		EnrollmentID: id, Approver: f.approver, Tenant: f.tenant, OwnerUserID: f.owner,
		ReplacesMachineID: f.replaces,
	})
}

func (f *fakeCP) confirm(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	v, err := wire.Decode(wire.ChanHTTP, "enrollment.confirm.request", body)
	if err != nil {
		f.problem(w, "bad_request")
		return
	}
	req := *v.(*wire.EnrollmentConfirmRequest)
	f.mu.Lock()
	msg, _ := protocol.EnrollConfirm{
		CPOrigin: f.origin, EnrollmentID: "enr_1", DevicePub: [32]byte(f.devicePub),
		EnrollChallenge: [32]byte(f.challenge), Decision: req.Decision,
		TenantID: f.tenant.ID, OwnerUserID: f.owner,
	}.Encode()
	sig, _ := protocol.DecodeBase64URL(req.Sig)
	ok := protocol.VerifyEd25519(f.devicePub, msg, sig)
	f.confirms = append(f.confirms, req)
	f.sigOK = append(f.sigOK, ok)
	f.mu.Unlock()
	if !ok {
		f.problem(w, "bad_request")
		return
	}
	if req.Decision == protocol.DecisionReject {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	anchor, _, _ := ed25519.GenerateKey(nil)
	owner := wire.Principal{Iss: f.origin, Sub: f.owner, Ten: f.tenant.ID}
	if f.ownerReply != nil {
		owner = *f.ownerReply
	}
	kv, mid := uint32(1), "m_new"
	if f.confirmKV != 0 {
		kv = f.confirmKV
	}
	if f.confirmMachine != "" {
		mid = f.confirmMachine
	}
	f.write(w, http.StatusOK, wire.EnrollmentConfirmResponse{
		MachineID: mid, KeyVersion: kv, Owner: owner,
		ContinuityToken: protocol.EncodeBase64URL(bytes.Repeat([]byte{9}, 32)),
		PermitAnchors:   []wire.Anchor{{Kid: "k1", Pub: protocol.EncodeBase64URL(anchor)}},
	})
}

func testDir(t *testing.T) *devstate.Dir {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("non-root only")
	}
	d, err := devstate.Open(filepath.Join(t.TempDir(), "lem"))
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func noSleep(ctx context.Context, d time.Duration) error { return ctx.Err() }

func (f *fakeCP) config(t *testing.T, d *devstate.Dir, out *bytes.Buffer) Config {
	return Config{
		CPOrigin: f.origin, Dir: d, Hints: wire.Hints{Hostname: "box"},
		Out: out, HTTP: f.srv.Client(), Sleep: noSleep,
	}
}

func TestUnattendedEnrollmentPersists(t *testing.T) {
	f := newFakeCP(t)
	f.pending = 2
	d := testDir(t)
	var out bytes.Buffer
	c := f.config(t, d, &out)
	c.ExpectIssuer, c.ExpectAccount = "https://accounts.google.com", "ALICE@example.com"
	e, err := Run(context.Background(), c)
	if err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}
	if e.MachineID != "m_new" || !f.sigOK[0] || f.confirms[0].Decision != "accept" {
		t.Fatalf("enrollment %+v, confirms %+v", e, f.confirms)
	}
	got, err := d.LoadEnrollment()
	if err != nil || got.MachineID != "m_new" || got.Owner.Sub != "u_alice" {
		t.Fatalf("persisted %+v %v", got, err)
	}
	k, err := d.LoadKey()
	if err != nil {
		t.Fatal(err)
	}
	if pub := k.Public(); !bytes.Equal(pub[:], f.devicePub) {
		t.Fatal("the persisted key is not the one bound at start")
	}
	s := out.String()
	if strings.Contains(s, "BCDFGHJK") || !strings.Contains(s, "BCDF-GHJK") || strings.Contains(s, "/enroll?") {
		t.Fatalf("code display wrong (pre-filled link?):\n%s", s)
	}
	if !strings.Contains(s, k.Fingerprint()) {
		t.Fatal("the key fingerprint was not shown")
	}
	if _, err := Run(context.Background(), c); !errors.Is(err, ErrAlreadyEnrolled) {
		t.Fatalf("second enrollment: %v", err)
	}
}

// A removed machine's state directory (the revoked marker, here with its
// enrollment.json deleted by hand) is refused before anything is sent or
// written: the engine would refuse to start in it anyway.
func TestRevokedStateDirectoryIsRefused(t *testing.T) {
	f := newFakeCP(t)
	d := testDir(t)
	if err := d.MarkRevoked(); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	c := f.config(t, d, &out)
	c.ExpectIssuer, c.ExpectAccount = "https://accounts.google.com", "ALICE@example.com"
	if _, err := Run(context.Background(), c); !errors.Is(err, ErrRevokedState) {
		t.Fatalf("enrollment into a revoked directory: %v", err)
	}
	if len(f.confirms) != 0 || f.devicePub != nil {
		t.Fatal("the control plane was contacted")
	}
	if _, err := d.LoadKey(); err == nil {
		t.Fatal("a key was written")
	}
}

func TestSlowDownAddsFiveSeconds(t *testing.T) {
	f := newFakeCP(t)
	f.slowDowns, f.pending = 2, 3
	d := testDir(t)
	var out bytes.Buffer
	c := f.config(t, d, &out)
	c.ExpectIssuer, c.ExpectAccount = "https://accounts.google.com", "alice@example.com"
	var waits []time.Duration
	c.Sleep = func(_ context.Context, d time.Duration) error { waits = append(waits, d); return nil }
	if _, err := Run(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	want := []time.Duration{1 * time.Second, 6 * time.Second, 11 * time.Second, 11 * time.Second}
	if len(waits) != len(want) {
		t.Fatalf("waits %v", waits)
	}
	for i := range want {
		if waits[i] != want[i] {
			t.Fatalf("waits %v, want %v", waits, want)
		}
	}
}

// N-06: the expectation check, issuer and email. Each case must leave no
// machine (no enrollment.json), send a signed reject, and fail.
func TestN06ExpectationMismatchRejects(t *testing.T) {
	cases := map[string]func(f *fakeCP, c *Config){
		"other account":          func(f *fakeCP, c *Config) { f.approver.Email = "bob@example.com" },
		"same email, other iss":  func(f *fakeCP, c *Config) { f.approver.Issuer = "https://idp.evil.example" },
		"unverified email":       func(f *fakeCP, c *Config) { f.approver.EmailVerified = false },
		"other tenant":           func(f *fakeCP, c *Config) { c.ExpectTenant = "t_other" },
		"issuer differs by case": func(f *fakeCP, c *Config) { c.ExpectIssuer = "https://Accounts.google.com" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFakeCP(t)
			d := testDir(t)
			var out bytes.Buffer
			c := f.config(t, d, &out)
			c.ExpectIssuer, c.ExpectAccount = "https://accounts.google.com", "alice@example.com"
			mutate(f, &c)
			if _, err := Run(context.Background(), c); !errors.Is(err, ErrDenied) {
				t.Fatalf("got %v", err)
			}
			if len(f.confirms) != 1 || f.confirms[0].Decision != "reject" || !f.sigOK[0] {
				t.Fatalf("confirms %+v", f.confirms)
			}
			if _, err := d.LoadEnrollment(); !errors.Is(err, devstate.ErrNotExist) {
				t.Fatal("a machine was persisted")
			}
		})
	}
}

// N-07: interactive confirmation needs exactly "yes".
func TestN07InteractiveNeedsExactlyYes(t *testing.T) {
	for _, answer := range []string{"y\n", "\n", "no\n", "YES\n", "yes please\n", " yes\n", ""} {
		f := newFakeCP(t)
		d := testDir(t)
		var out bytes.Buffer
		c := f.config(t, d, &out)
		c.Interactive, c.In = true, strings.NewReader(answer)
		if _, err := Run(context.Background(), c); !errors.Is(err, ErrDenied) {
			t.Fatalf("answer %q: %v", answer, err)
		}
		if len(f.confirms) != 1 || f.confirms[0].Decision != "reject" {
			t.Fatalf("answer %q: confirms %+v", answer, f.confirms)
		}
	}
	for _, answer := range []string{"yes\n", "yes\r\n", "yes"} {
		f := newFakeCP(t)
		d := testDir(t)
		var out bytes.Buffer
		c := f.config(t, d, &out)
		c.Interactive, c.In = true, strings.NewReader(answer)
		if _, err := Run(context.Background(), c); err != nil {
			t.Fatalf("answer %q: %v", answer, err)
		}
	}
}

// N-07: non-interactive enrollment without both flags refuses to start,
// before any key is made or anything is sent.
func TestN07UnattendedNeedsBothFlags(t *testing.T) {
	for _, set := range []func(c *Config){
		func(c *Config) {},
		func(c *Config) { c.ExpectIssuer = "https://accounts.google.com" },
		func(c *Config) { c.ExpectAccount = "alice@example.com" },
		func(c *Config) { c.ExpectTenant = "t_alice" },
		func(c *Config) { c.Interactive = true; c.ExpectAccount = "alice@example.com" },
	} {
		f := newFakeCP(t)
		d := testDir(t)
		var out bytes.Buffer
		c := f.config(t, d, &out)
		set(&c)
		if _, err := Run(context.Background(), c); !errors.Is(err, ErrNeedExpect) {
			t.Fatalf("got %v", err)
		}
		if f.starts != 0 {
			t.Fatal("enrollment started without the flags")
		}
		if _, err := os.Stat(filepath.Join(d.Path(), devstate.KeyFile)); err == nil {
			t.Fatal("a key was made")
		}
	}
}

// N-07: hostile display text. The wire contract refuses control and bidi
// characters in the exchange response, so such a response fails the
// enrollment closed, and Sanitize strips what a looser decoder would let
// through.
func TestN07HostileApproverTextFailsClosed(t *testing.T) {
	f := newFakeCP(t)
	f.rawExch = []byte(`{"enrollment_id":"enr_1","approver":{"name":"\u001b[2J\u001b]0;pwn\u0007Mallory\u202e","email":"m@example.com","email_verified":true,"issuer":"https://accounts.google.com"},"tenant":{"id":"t_alice","name":"T"},"owner_user_id":"u_alice"}`)
	d := testDir(t)
	var out bytes.Buffer
	c := f.config(t, d, &out)
	c.Interactive, c.In = true, strings.NewReader("yes\n")
	if _, err := Run(context.Background(), c); err == nil {
		t.Fatal("an exchange response with ESC and bidi characters was accepted")
	}
	if strings.ContainsAny(out.String(), "\x1b\u202e") {
		t.Fatal("hostile characters reached the terminal")
	}
}

// R2-2: issuer and email are shown before the display name.
func TestShowOrder(t *testing.T) {
	var out bytes.Buffer
	c := Config{Out: &out}
	c.show(wire.EnrollmentExchangeResponse{
		Approver: wire.Approver{Name: "Name", Email: "e@x.com", EmailVerified: true, Issuer: "https://iss.example"},
		Tenant:   wire.Tenant{ID: "t", Name: "Ten"}, ReplacesMachineID: "m_old",
	})
	s := out.String()
	iss, email, name := strings.Index(s, "https://iss.example"), strings.Index(s, "e@x.com"), strings.Index(s, "Name")
	if !(iss >= 0 && iss < email && email < name) {
		t.Fatalf("order wrong:\n%s", s)
	}
	if !strings.Contains(s, "replaces machine m_old") {
		t.Fatalf("replacement not shown:\n%s", s)
	}
}

// App. B: the owner pinned is the one displayed and signed.
func TestConfirmNamingAnotherOwnerIsRefused(t *testing.T) {
	f := newFakeCP(t)
	f.ownerReply = &wire.Principal{Iss: f.origin, Sub: "u_mallory", Ten: "t_alice"}
	d := testDir(t)
	var out bytes.Buffer
	c := f.config(t, d, &out)
	c.ExpectIssuer, c.ExpectAccount = "https://accounts.google.com", "alice@example.com"
	if _, err := Run(context.Background(), c); err == nil {
		t.Fatal("pinned an owner that was not approved")
	}
	if _, err := d.LoadEnrollment(); !errors.Is(err, devstate.ErrNotExist) {
		t.Fatal("enrollment persisted")
	}
}

// N-14 (engine half): a CP with an untrusted certificate is refused.
func TestUntrustedCPRefused(t *testing.T) {
	f := newFakeCP(t)
	t.Setenv(tlstrust.CAFileEnv, "")
	d := testDir(t)
	var out bytes.Buffer
	c := f.config(t, d, &out)
	c.HTTP = nil // the production client: system roots only
	c.ExpectIssuer, c.ExpectAccount = "https://accounts.google.com", "alice@example.com"
	if _, err := Run(context.Background(), c); err == nil || f.starts != 0 {
		t.Fatalf("untrusted CP: %v (starts %d)", err, f.starts)
	}
	// With the CA configured the same client succeeds.
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: f.srv.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(tlstrust.CAFileEnv, ca)
	if _, err := Run(context.Background(), c); err != nil {
		t.Fatal(err)
	}
}

// An approving account with no email (the contract is making email
// optional): a warning, never a placeholder, and unattended enrollment
// always rejects, even with a matcher that would accept anything.
func TestApproverWithoutEmail(t *testing.T) {
	var out bytes.Buffer
	c := Config{Out: &out, ExpectIssuer: "https://iss.example", ExpectAccount: "a@x.com",
		Match: func(expect.Approver, string, string) bool { return true }}
	ex := wire.EnrollmentExchangeResponse{
		Approver: wire.Approver{Name: "Name", EmailVerified: true, Issuer: "https://iss.example"},
		Tenant:   wire.Tenant{ID: "t", Name: "Ten"},
	}
	c.show(ex)
	s := out.String()
	if !strings.Contains(s, "WARNING: the approving account has no email address") ||
		strings.Contains(s, "(none)") || strings.Contains(s, "email:") {
		t.Fatalf("display:\n%s", s)
	}
	if c.unattendedAccept(ex) {
		t.Fatal("--expect-account matched an approver with no email")
	}
	ex.Approver.Email = "a@x.com"
	if !c.unattendedAccept(ex) {
		t.Fatal("the matcher was not consulted")
	}
}

// The rule itself is the control plane's (internal/cp/enroll/expect); the
// engine's default is that function.
func TestDefaultMatcherIsTheSharedRule(t *testing.T) {
	a := expect.Approver{Issuer: "https://accounts.google.com", Email: "Alice@Example.com", EmailVerified: true}
	if !expect.Matches(a, "https://accounts.google.com", "alice@example.COM") {
		t.Fatal("case-insensitive email did not match")
	}
	a.EmailVerified = false
	if expect.Matches(a, "https://accounts.google.com", "alice@example.com") {
		t.Fatal("unverified email matched")
	}
}

func unattended(f *fakeCP, d *devstate.Dir, out *bytes.Buffer) Config {
	c := f.config(nil, d, out)
	c.ExpectIssuer, c.ExpectAccount = "https://accounts.google.com", "alice@example.com"
	return c
}

// S3 (A2): an exchange naming another enrollment than the one started is
// refused, and nothing is confirmed.
func TestExchangeForAnotherEnrollmentIsRefused(t *testing.T) {
	f := newFakeCP(t)
	f.exchID = "enr_other"
	d := testDir(t)
	var out bytes.Buffer
	if _, err := Run(context.Background(), unattended(f, d, &out)); err == nil || !strings.Contains(err.Error(), "another enrollment") {
		t.Fatalf("got %v", err)
	}
	if len(f.confirms) != 0 {
		t.Fatal("confirmed")
	}
}

// S3 (A3): polling stops when the code expires.
func TestPollingStopsAtExpiry(t *testing.T) {
	f := newFakeCP(t)
	f.expiresIn, f.pending = 1, 1<<30
	d := testDir(t)
	var out bytes.Buffer
	c := unattended(f, d, &out)
	c.Sleep = func(ctx context.Context, _ time.Duration) error { return sleep(ctx, 50*time.Millisecond) }
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := Run(ctx, c); err == nil || !strings.Contains(err.Error(), "expired") {
		t.Fatalf("got %v", err)
	}
}

// S3 (A4): access_denied ends polling at once.
func TestAccessDeniedEndsPolling(t *testing.T) {
	f := newFakeCP(t)
	f.pending, f.denyAt = 1<<30, 2
	d := testDir(t)
	var out bytes.Buffer
	if _, err := Run(context.Background(), unattended(f, d, &out)); !errors.Is(err, ErrDenied) {
		t.Fatalf("got %v", err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.exchanges != 2 {
		t.Fatalf("%d exchanges after access_denied at the second", f.exchanges)
	}
}

// N3: typed-ahead input is flushed before the prompt reads.
func TestTypedAheadInputIsFlushedBeforeThePrompt(t *testing.T) {
	f := newFakeCP(t)
	d := testDir(t)
	var out bytes.Buffer
	c := f.config(t, d, &out)
	in := &typedAhead{pending: "yes\n"}
	c.Interactive, c.In, c.Flush = true, in, in.flush
	if _, err := Run(context.Background(), c); !errors.Is(err, ErrDenied) {
		t.Fatalf("a typed-ahead yes answered the prompt: %v", err)
	}
	if !in.flushed {
		t.Fatal("not flushed")
	}
}

// typedAhead holds input "typed" before the prompt; flush discards it.
type typedAhead struct {
	pending string
	flushed bool
}

func (r *typedAhead) flush() { r.pending, r.flushed = "", true }

func (r *typedAhead) Read(p []byte) (int, error) {
	if r.pending == "" {
		return 0, io.EOF
	}
	n := copy(p, r.pending)
	r.pending = r.pending[n:]
	return n, nil
}

// N4: a verification link that carries the code is refused (no pre-fill).
func TestVerificationLinkWithTheCodeIsRefused(t *testing.T) {
	for _, q := range []string{"/enroll?code=BCDFGHJK", "/enroll/bcdf-ghjk"} {
		f := newFakeCP(t)
		f.verifyURI = f.origin + q
		d := testDir(t)
		var out bytes.Buffer
		if _, err := Run(context.Background(), unattended(f, d, &out)); err == nil || !strings.Contains(err.Error(), "contains the code") {
			t.Fatalf("%s: %v", q, err)
		}
		if f.exchanges != 0 {
			t.Fatal("polled")
		}
	}
}

// N4: key_version is 1 for a new machine; a replacement keeps the replaced
// machine's ID with key_version 2 or more (ADR-0002 §11).
func TestConfirmKeyVersion(t *testing.T) {
	cases := []struct {
		name              string
		replaces, machine string
		kv                uint32
		ok                bool
	}{
		{"new machine, 1", "", "", 1, true},
		{"new machine, 2", "", "", 2, false},
		{"replacement, 2, same ID", "m_old", "m_old", 2, true},
		{"replacement, 1", "m_old", "m_old", 1, false},
		{"replacement, other ID", "m_old", "m_new", 2, false},
	}
	for _, c := range cases {
		f := newFakeCP(t)
		f.replaces, f.confirmMachine, f.confirmKV = c.replaces, c.machine, c.kv
		d := testDir(t)
		var out bytes.Buffer
		_, err := Run(context.Background(), unattended(f, d, &out))
		if (err == nil) != c.ok {
			t.Errorf("%s: %v", c.name, err)
		}
		if _, lerr := d.LoadEnrollment(); (lerr == nil) != c.ok {
			t.Errorf("%s: persisted %v", c.name, lerr == nil)
		}
		// Only an enrollment of a new machine writes the first state.json.
		_, serr := os.Stat(filepath.Join(d.Path(), state.FileName))
		if want := c.ok && c.replaces == ""; (serr == nil) != want {
			t.Errorf("%s: state.json written %v, want %v", c.name, serr == nil, want)
		}
	}
}

// A new machine's first engine start reports no state loss: enrollment
// wrote its state (ADR-0013 §5.1: otherwise its first run ends a deleted
// app's shares lost_on_machine, not resource_gone). A replacement's first
// start does: the replaced machine's grants are gone (lost_on_machine),
// and its surviving terminals are adopted (ADR-0004 §8). A state.json in
// the directory before enrollment is kept as it was.
func TestFirstStartAfterEnrollment(t *testing.T) {
	enrolled := func(t *testing.T, replaces string, before []byte) (*devstate.Dir, state.Opened) {
		t.Helper()
		f := newFakeCP(t)
		if replaces != "" {
			f.replaces, f.confirmMachine, f.confirmKV = replaces, replaces, 2
		}
		d := testDir(t)
		if before != nil {
			if err := os.WriteFile(filepath.Join(d.Path(), state.FileName), before, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		var out bytes.Buffer
		if _, err := Run(context.Background(), unattended(f, d, &out)); err != nil {
			t.Fatalf("%v\n%s", err, out.String())
		}
		if before != nil {
			if got, _ := os.ReadFile(filepath.Join(d.Path(), state.FileName)); !bytes.Equal(got, before) {
				t.Fatalf("enrollment rewrote the state.json it found:\n%s", got)
			}
		}
		// What lem engine run does next (cmd/lem/engine.go).
		if err := state.CheckDir(d.Path(), os.Geteuid()); err != nil {
			t.Fatal(err)
		}
		_, op, err := state.Open(d.Path(), true, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		return d, op
	}
	t.Run("new machine", func(t *testing.T) {
		if _, op := enrolled(t, "", nil); op.Lost || op.Degraded != "" {
			t.Fatalf("a new machine's first start reported %+v", op)
		}
	})
	t.Run("replacement", func(t *testing.T) {
		if _, op := enrolled(t, "m_old", nil); !op.Lost {
			t.Fatalf("a replacement's first start did not report the replaced machine's state lost: %+v", op)
		}
	})
	t.Run("existing state kept", func(t *testing.T) {
		before := []byte(`{"schema":1,"state_id":"AAAAAAAAAAAAAAAAAAAAAA","resources":[],"operations":[],"revoked":[]}` + "\n")
		if _, op := enrolled(t, "", before); op.Lost {
			t.Fatalf("a kept state reported %+v", op)
		}
	})
	// SECURE: once enrolled, deleting state.json is state loss, not a
	// first run, however soon after enrollment.
	t.Run("deleted after enrollment", func(t *testing.T) {
		d, _ := enrolled(t, "", nil)
		if err := os.Remove(filepath.Join(d.Path(), state.FileName)); err != nil {
			t.Fatal(err)
		}
		if _, op, err := state.Open(d.Path(), true, time.Now()); err != nil || !op.Lost {
			t.Fatalf("SECURE: state.json deleted after enrollment was not reported as state loss: %+v %v", op, err)
		}
	})
}
