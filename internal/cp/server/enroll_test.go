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

package server_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/enroll"
	"github.com/lem-app/lem/internal/cp/enroll/expect"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func signedIn(t *testing.T, h *cptest.Harness, issuer string, sub string) (*cptest.Browser, string, string) {
	t.Helper()
	b := h.NewBrowser()
	b.Login(issuer, sub)
	_, tenant, user := b.Me()
	return b, tenant, user
}

func TestEnrollmentHappyPath(t *testing.T) {
	h := cptest.New(t)
	b, tenant, user := signedIn(t, h, "idp", cptest.Alice.Subject)
	a := h.NewEngine("192.0.2.1")
	s := a.Start()

	// Codes: 32-byte device code, 8 characters of the RFC 8628 alphabet.
	if raw, err := protocol.DecodeBase64URL(s.DeviceCode); err != nil || len(raw) != 32 {
		t.Fatalf("device_code %q", s.DeviceCode)
	}
	if code, err := wire.NormalizeUserCode(s.UserCode); err != nil || code != s.UserCode || !strings.HasPrefix(s.EnrollmentID, "enr_") {
		t.Fatalf("user_code %q, enrollment_id %q", s.UserCode, s.EnrollmentID)
	}
	if s.ExpiresIn != 600 || s.Interval != 5 {
		t.Fatalf("expires_in %d interval %d", s.ExpiresIn, s.Interval)
	}

	// The approval page sees the hints, the fingerprint and the network.
	resp := b.Lookup(s.UserCode)
	lk := cptest.Body[wire.EnrollmentLookupResponse](t, resp, "enrollment.lookup.response")
	fp, _ := protocol.HumanFingerprint(a.Pub)
	if lk.EnrollmentID != s.EnrollmentID || lk.KeyFingerprint != fp || lk.StartNetwork != "192.0.2.0/24" ||
		lk.Hints != (wire.Hints{Hostname: "box", OS: "linux", EngineVersion: "0.1.0"}) ||
		lk.ExpiresAt != h.Clock.Now().Add(enroll.Lifetime).UnixMilli() {
		t.Fatalf("lookup: %+v", lk)
	}
	// The approval must echo the enrollment the lookup showed.
	if resp := b.Approve(s.UserCode, tenant, map[string]string{"enrollment_id": "enr_01OTHER0000000000000000000"}); resp.Status != http.StatusNotFound {
		t.Fatalf("approve with another enrollment_id: %d", resp.Status)
	}
	if resp := b.Approve(s.UserCode, tenant, map[string]string{"alias": "laptop"}); resp.Status != http.StatusNoContent {
		t.Fatalf("approve: %d %s", resp.Status, resp.Body)
	}
	ex := a.Approved(s.DeviceCode)
	if ex.EnrollmentID != s.EnrollmentID || ex.OwnerUserID != user || ex.Approver.Email != cptest.Alice.Email || !ex.Approver.EmailVerified ||
		ex.Approver.Issuer != h.IdP.Issuer() || ex.Approver.Name != cptest.Alice.Name || ex.Tenant.ID != tenant || ex.ReplacesMachineID != "" {
		t.Fatalf("exchange: %+v", ex)
	}
	if h.MachineCount() != 0 {
		t.Fatal("a machine exists before confirmation")
	}
	sig := cptest.SignConfirm(t, a.Priv, s, a.Pub, protocol.DecisionAccept, tenant, user)
	resp = a.Confirm(s.DeviceCode, protocol.DecisionAccept, sig)
	c := cptest.Body[wire.EnrollmentConfirmResponse](t, resp, "enrollment.confirm.response")
	if resp.Status != http.StatusOK || c.KeyVersion != 1 || c.Owner != (wire.Principal{Iss: cptest.Origin, Sub: user, Ten: tenant}) {
		t.Fatalf("confirm: %d %s", resp.Status, resp.Body)
	}
	if len(c.PermitAnchors) != 1 || c.PermitAnchors[0].Kid != h.Core.Signer.KID() ||
		c.PermitAnchors[0].Pub != protocol.EncodeBase64URL(h.Core.Signer.Anchors()[h.Core.Signer.KID()]) {
		t.Fatalf("anchors %v", c.PermitAnchors)
	}
	m, err := h.Core.DB.MachineByPublicKey(context.Background(), a.Pub)
	if err != nil || m.ID != c.MachineID || m.TenantID != tenant || m.OwnerUserID != user || m.Status != "active" {
		t.Fatalf("machine %+v %v", m, err)
	}
	tok, _ := protocol.DecodeBase64URL(c.ContinuityToken)
	if !bytes.Equal(m.ContinuityCurHash, sha(tok)) || m.ContinuityPendingHash != nil {
		t.Fatal("continuity token not stored as its hash")
	}
	// The dashboard lists it.
	list := cptest.Body[wire.MachineListResponse](t, b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
	if len(list.Machines) != 1 || list.Machines[0].MachineID != c.MachineID || list.Machines[0].Alias != "laptop" ||
		list.Machines[0].Status != "active" || list.Machines[0].KeyVersion != 1 {
		t.Fatalf("list %+v", list)
	}
	// Single use: the device code is spent.
	if resp := a.Confirm(s.DeviceCode, protocol.DecisionAccept, sig); resp.Error() != "bad_request" {
		t.Fatalf("second confirm: %d %s", resp.Status, resp.Body)
	}
	h.Clock.Advance(10 * time.Second)
	if resp := a.Exchange(s.DeviceCode); resp.Error() != "bad_request" {
		t.Fatalf("exchange after confirm: %d %s", resp.Status, resp.Body)
	}
}

// Both phishing directions (§6, review B1).
func TestPhishingDirections(t *testing.T) {
	t.Run("stolen user_code approved into the thief's tenant", func(t *testing.T) {
		h := cptest.New(t)
		thief, thiefTenant, thiefID := signedIn(t, h, "idp", cptest.Bob.Subject)
		victimEngine := h.NewEngine("192.0.2.2")
		s := victimEngine.Start()
		if resp := thief.Approve(s.UserCode, thiefTenant, nil); resp.Status != http.StatusNoContent {
			t.Fatalf("approve: %d", resp.Status)
		}
		// The engine learns who approved, and into which tenant: not Alice.
		ex := victimEngine.Approved(s.DeviceCode)
		if ex.OwnerUserID != thiefID || ex.Approver.Email != cptest.Bob.Email || ex.Tenant.ID != thiefTenant {
			t.Fatalf("exchange hid the approver: %+v", ex)
		}
		if expect.Matches(expect.Approver{Issuer: ex.Approver.Issuer, Email: ex.Approver.Email, EmailVerified: ex.Approver.EmailVerified},
			h.IdP.Issuer(), cptest.Alice.Email) {
			t.Fatal("--expect-account alice matched Bob")
		}
		// The engine rejects; nothing is created and the approver is told.
		sig := cptest.SignConfirm(t, victimEngine.Priv, s, victimEngine.Pub, protocol.DecisionReject, ex.Tenant.ID, ex.OwnerUserID)
		if resp := victimEngine.Confirm(s.DeviceCode, protocol.DecisionReject, sig); resp.Status != http.StatusNoContent {
			t.Fatalf("reject: %d %s", resp.Status, resp.Body)
		}
		if h.MachineCount() != 0 {
			t.Fatal("a rejected enrollment created a machine")
		}
		evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.EnrollmentDenied)
		if len(evs) != 1 || evs[0].ActorID != thiefID || evs[0].TenantID != thiefTenant {
			t.Fatalf("approver not notified: %+v", evs)
		}
		h.Clock.Advance(10 * time.Second)
		if resp := victimEngine.Exchange(s.DeviceCode); resp.Error() != "access_denied" {
			t.Fatalf("exchange after reject: %s", resp.Body)
		}
	})
	t.Run("victim lured into approving an attacker's machine", func(t *testing.T) {
		h := cptest.New(t)
		victim, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		resp := h.NewEngine("198.51.100.7").StartWith(mustKey(t))
		// No pre-filled link: the URI carries no code, and the response has
		// no verification_uri_complete.
		if bytes.Contains(resp.Body, []byte("verification_uri_complete")) {
			t.Fatal("start offers verification_uri_complete")
		}
		s := cptest.Body[wire.EnrollmentStartResponse](t, resp, "enrollment.start.response")
		if s.VerificationURI != cptest.Origin+"/enroll" {
			t.Fatalf("verification_uri %q", s.VerificationURI)
		}
		// A link cannot approve: approval is a POST under the Origin rule,
		// and a GET carrying the code does nothing.
		if r := victim.Do(http.MethodGet, "/v1/enrollments/approve?user_code="+s.UserCode, nil); r.Status != http.StatusNotFound || r.Error() != "not_found" {
			t.Fatalf("GET approve: %d %s", r.Status, r.Body)
		}
		// What the victim is shown before approving (the page adds the
		// warning text): the key fingerprint and the network the request
		// came from.
		lk := cptest.Body[wire.EnrollmentLookupResponse](t, victim.Lookup(s.UserCode), "enrollment.lookup.response")
		if lk.StartNetwork != "198.51.100.0/24" || lk.KeyFingerprint == "" {
			t.Fatalf("lookup %+v", lk)
		}
	})
}

func mustKey(t *testing.T) ed25519.PublicKey {
	t.Helper()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return pub
}

// N-06: the CP reports the approver so that --expect-issuer and
// --expect-account bind both the issuer and a verified email.
func TestN06ExpectationIssuerBinding(t *testing.T) {
	approveAs := func(t *testing.T, issuer, sub string) wire.EnrollmentExchangeResponse {
		h := cptest.New(t)
		b, tenant, _ := signedIn(t, h, issuer, sub)
		a := h.NewEngine("192.0.2.3")
		s := a.Start()
		if resp := b.Approve(s.UserCode, tenant, nil); resp.Status != http.StatusNoContent {
			t.Fatalf("approve: %d", resp.Status)
		}
		ex := a.Approved(s.DeviceCode)
		ex.Approver.Issuer = strings.Replace(ex.Approver.Issuer, h.IdP.Issuer(), "IDP", 1)
		ex.Approver.Issuer = strings.Replace(ex.Approver.Issuer, h.Other.Issuer(), "OTHER", 1)
		return ex
	}
	match := func(ex wire.EnrollmentExchangeResponse, iss, account string) bool {
		return expect.Matches(expect.Approver{Issuer: ex.Approver.Issuer, Email: ex.Approver.Email,
			EmailVerified: ex.Approver.EmailVerified}, iss, account)
	}
	t.Run("B approves an engine expecting A", func(t *testing.T) {
		if ex := approveAs(t, "idp", cptest.Bob.Subject); match(ex, "IDP", cptest.Alice.Email) {
			t.Fatal("matched")
		}
	})
	t.Run("A's email at a different issuer that asserts email_verified", func(t *testing.T) {
		if ex := approveAs(t, "other", cptest.Alice.Subject); match(ex, "IDP", cptest.Alice.Email) {
			t.Fatal("matched")
		}
	})
	t.Run("issuer not marked authoritative for email", func(t *testing.T) {
		ex := approveAs(t, "other", cptest.Alice.Subject)
		if ex.Approver.EmailVerified {
			t.Fatal("email_verified reported for an issuer not trusted for email")
		}
		if match(ex, "OTHER", cptest.Alice.Email) {
			t.Fatal("matched")
		}
	})
	t.Run("control: A at the trusted issuer matches, case-insensitively", func(t *testing.T) {
		if ex := approveAs(t, "idp", cptest.Alice.Subject); !match(ex, "IDP", strings.ToUpper(cptest.Alice.Email)) {
			t.Fatal("did not match")
		}
	})
	t.Run("both expectations are required", func(t *testing.T) {
		ex := approveAs(t, "idp", cptest.Alice.Subject)
		if match(ex, "", cptest.Alice.Email) || match(ex, "IDP", "") {
			t.Fatal("one expectation sufficed")
		}
	})
}

// N-08 and "key swap after start": M_confirm must be signed by the key
// bound at start, over the tenant and approver the CP recorded.
func TestN08ConfirmBinding(t *testing.T) {
	type tc struct {
		sign func(t *testing.T, a *cptest.Engine, s wire.EnrollmentStartResponse, tenant, user string) string
	}
	other := func(t *testing.T) ed25519.PrivateKey {
		_, k, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	cases := map[string]tc{
		"signed by another key": {func(t *testing.T, a *cptest.Engine, s wire.EnrollmentStartResponse, tenant, user string) string {
			return cptest.SignConfirm(t, other(t), s, a.Pub, protocol.DecisionAccept, tenant, user)
		}},
		"key swapped after start": {func(t *testing.T, a *cptest.Engine, s wire.EnrollmentStartResponse, tenant, user string) string {
			k := other(t)
			return cptest.SignConfirm(t, k, s, k.Public().(ed25519.PublicKey), protocol.DecisionAccept, tenant, user)
		}},
		"names another tenant": {func(t *testing.T, a *cptest.Engine, s wire.EnrollmentStartResponse, _, user string) string {
			return cptest.SignConfirm(t, a.Priv, s, a.Pub, protocol.DecisionAccept, "t_01ATTACKERTENANT0000000000", user)
		}},
		"names another approver": {func(t *testing.T, a *cptest.Engine, s wire.EnrollmentStartResponse, tenant, _ string) string {
			return cptest.SignConfirm(t, a.Priv, s, a.Pub, protocol.DecisionAccept, tenant, "u_01SOMEONEELSE00000000000000")
		}},
		"signed as reject, sent as accept": {func(t *testing.T, a *cptest.Engine, s wire.EnrollmentStartResponse, tenant, user string) string {
			return cptest.SignConfirm(t, a.Priv, s, a.Pub, protocol.DecisionReject, tenant, user)
		}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			h := cptest.New(t)
			b, tenant, user := signedIn(t, h, "idp", cptest.Alice.Subject)
			a := h.NewEngine("192.0.2.4")
			s := a.Start()
			if resp := b.Approve(s.UserCode, tenant, nil); resp.Status != http.StatusNoContent {
				t.Fatalf("approve: %d", resp.Status)
			}
			a.Approved(s.DeviceCode)
			resp := a.Confirm(s.DeviceCode, protocol.DecisionAccept, c.sign(t, a, s, tenant, user))
			if resp.Status != http.StatusBadRequest || resp.Error() != "bad_request" {
				t.Fatalf("confirm: %d %s", resp.Status, resp.Body)
			}
			if h.MachineCount() != 0 {
				t.Fatal("machine created")
			}
			// The enrollment is over: even the right signature is refused now.
			good := cptest.SignConfirm(t, a.Priv, s, a.Pub, protocol.DecisionAccept, tenant, user)
			if resp := a.Confirm(s.DeviceCode, protocol.DecisionAccept, good); resp.Status == http.StatusOK {
				t.Fatal("enrollment usable after a bad confirm")
			}
		})
	}
}

// N-10 and the replayed, expired and consumed codes.
func TestN10EnrollmentHygiene(t *testing.T) {
	t.Run("key ever recorded: active, replaced, revoked → 409", func(t *testing.T) {
		h := cptest.New(t)
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		first := h.NewEngine("192.0.2.5")
		c := cptest.Enroll(t, b, first, nil)
		if resp := h.NewEngine("192.0.2.6").StartWith(first.Pub); resp.Status != http.StatusConflict {
			t.Fatalf("active key: %d", resp.Status)
		}
		// Replace the machine; the first key is now "replaced".
		second := h.NewEngine("192.0.2.7")
		cptest.Enroll(t, b, second, map[string]string{"replaces_machine_id": c.MachineID})
		if resp := h.NewEngine("192.0.2.8").StartWith(first.Pub); resp.Status != http.StatusConflict {
			t.Fatalf("replaced key: %d", resp.Status)
		}
		if _, err := h.Core.DB.SQL().Exec(`UPDATE machines SET status = 'revoked'`); err != nil {
			t.Fatal(err)
		}
		if resp := h.NewEngine("192.0.2.9").StartWith(second.Pub); resp.Status != http.StatusConflict {
			t.Fatalf("revoked machine's key: %d", resp.Status)
		}
	})
	t.Run("small-order and malformed keys → 400", func(t *testing.T) {
		h := cptest.New(t)
		identity := append([]byte{1}, make([]byte, 31)...) // the neutral point, order 1
		order8, _ := hex.DecodeString("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a")
		for name, k := range map[string][]byte{"identity": identity, "order 8": order8, "short": make([]byte, 31)} {
			if resp := h.NewEngine("192.0.2.30").StartWith(k); resp.Status != http.StatusBadRequest {
				t.Errorf("%s: %d", name, resp.Status)
			}
		}
		if resp := h.NewEngine("192.0.2.31").Post("/v1/enrollments", map[string]any{"device_pub": protocol.EncodeBase64URL(mustKey(t)) + "="}); resp.Status != http.StatusBadRequest {
			t.Errorf("padded base64: %d", resp.Status)
		}
	})
	t.Run("11th start from one IPv4 address in an hour → 429", func(t *testing.T) {
		h := cptest.New(t)
		a := h.NewEngine("203.0.113.1")
		for i := 0; i < 10; i++ {
			// Invalid starts count too; only three may be pending.
			if resp := a.StartWith(make([]byte, 5)); resp.Status != http.StatusBadRequest {
				t.Fatalf("start %d: %d", i+1, resp.Status)
			}
		}
		if resp := a.StartWith(mustKey(t)); resp.Status != http.StatusTooManyRequests {
			t.Fatalf("11th start: %d", resp.Status)
		}
		if resp := h.NewEngine("203.0.113.2").StartWith(mustKey(t)); resp.Status != http.StatusCreated {
			t.Fatalf("another address: %d", resp.Status)
		}
		h.Clock.Advance(time.Hour + time.Second)
		if resp := a.StartWith(mustKey(t)); resp.Status != http.StatusCreated {
			t.Fatalf("an hour later: %d", resp.Status)
		}
	})
	t.Run("IPv6 addresses in one /64 share the limit", func(t *testing.T) {
		h := cptest.New(t)
		for i := 0; i < 10; i++ {
			a := h.NewEngine(fmt.Sprintf("2001:db8:1:2::%x", i+1))
			if resp := a.StartWith(make([]byte, 5)); resp.Status != http.StatusBadRequest {
				t.Fatalf("start %d: %d", i+1, resp.Status)
			}
		}
		if resp := h.NewEngine("2001:db8:1:2:ffff::1").StartWith(mustKey(t)); resp.Status != http.StatusTooManyRequests {
			t.Fatalf("11th start in the /64: %d", resp.Status)
		}
		if resp := h.NewEngine("2001:db8:1:3::1").StartWith(mustKey(t)); resp.Status != http.StatusCreated {
			t.Fatalf("another /64: %d", resp.Status)
		}
	})
	t.Run("4th pending start → 429", func(t *testing.T) {
		h := cptest.New(t)
		for i := 0; i < 3; i++ {
			h.NewEngine("203.0.113.9").Start()
		}
		if resp := h.NewEngine("203.0.113.9").StartWith(mustKey(t)); resp.Status != http.StatusTooManyRequests || resp.Error() != "rate_limited" {
			t.Fatalf("4th pending: %d %s", resp.Status, resp.Body)
		}
		h.Clock.Advance(enroll.Lifetime + time.Second)
		if resp := h.NewEngine("203.0.113.9").StartWith(mustKey(t)); resp.Status != http.StatusCreated {
			t.Fatalf("after the others expired: %d", resp.Status)
		}
	})
	t.Run("11th wrong user_code in 10 min → locked", func(t *testing.T) {
		h := cptest.New(t)
		b, tenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		s := h.NewEngine("192.0.2.40").Start()
		for i := 0; i < 10; i++ {
			if resp := b.Approve("BBBBBBBB", tenant, nil); resp.Status != http.StatusNotFound {
				t.Fatalf("wrong code %d: %d", i+1, resp.Status)
			}
		}
		// Locked, even for the right code, and for lookups too.
		if resp := b.Approve(s.UserCode, tenant, nil); resp.Status != http.StatusTooManyRequests || resp.Error() != "rate_limited" {
			t.Fatalf("11th attempt: %d %s", resp.Status, resp.Body)
		}
		if resp := b.Do(http.MethodPost, "/v1/enrollments/lookup", map[string]string{"user_code": s.UserCode}); resp.Status != http.StatusTooManyRequests {
			t.Fatalf("lookup while locked: %d", resp.Status)
		}
		if evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.EnrollmentCodeLocked); len(evs) != 1 {
			t.Fatalf("lock not audited: %+v", evs)
		}
		// The same user in a new session is still locked (the count is per
		// user, R1); another user is not; the window ends.
		again, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		if resp := again.Do(http.MethodPost, "/v1/enrollments/lookup", map[string]string{"user_code": s.UserCode}); resp.Status != http.StatusTooManyRequests {
			t.Fatalf("same user, new session: %d", resp.Status)
		}
		other, _, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
		if resp := other.Do(http.MethodPost, "/v1/enrollments/lookup", map[string]string{"user_code": s.UserCode}); resp.Status != http.StatusOK {
			t.Fatalf("other user: %d", resp.Status)
		}
		h.Clock.Advance(enroll.CodeFailureWindow + time.Second)
		b.StepUp(cptest.Alice.Subject) // same session, a fresh callback
		s2 := h.NewEngine("192.0.2.41").Start()
		if resp := b.Approve(s2.UserCode, tenant, nil); resp.Status != http.StatusNoContent {
			t.Fatalf("after the window: %d %s", resp.Status, resp.Body)
		}
	})
	t.Run("replacement needs owner membership and step-up, never a URL parameter", func(t *testing.T) {
		h := cptest.New(t)
		alice, aliceTenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		bob, bobTenant, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
		c := cptest.Enroll(t, alice, h.NewEngine("192.0.2.50"), nil)

		// Bob cannot replace Alice's machine, into either tenant.
		s := h.NewEngine("192.0.2.51").Start()
		for _, tenant := range []string{bobTenant, aliceTenant} {
			if resp := bob.Approve(s.UserCode, tenant, map[string]string{"replaces_machine_id": c.MachineID}); resp.Status != http.StatusNotFound {
				t.Fatalf("Bob replacing Alice's machine into %s: %d", tenant, resp.Status)
			}
		}
		// Past the re-authentication window, Alice cannot.
		h.Clock.Advance(11 * time.Minute)
		if resp := alice.Approve(s.UserCode, aliceTenant, map[string]string{"replaces_machine_id": c.MachineID, "enrollment_id": "enr_00000000000000000000000000"}); resp.Error() != "reauth_required" {
			t.Fatalf("replacement without step-up: %d", resp.Status)
		}
		// A replaces_machine_id in the URL is ignored: this enrolls a new machine.
		alice.Login("idp", cptest.Alice.Subject)
		a := h.NewEngine("192.0.2.52")
		s2 := a.Start()
		eid := cptest.Body[wire.EnrollmentLookupResponse](t, alice.Lookup(s2.UserCode), "enrollment.lookup.response").EnrollmentID
		resp := alice.Do(http.MethodPost, "/v1/enrollments/approve?replaces_machine_id="+c.MachineID,
			map[string]string{"user_code": s2.UserCode, "tenant_id": aliceTenant, "enrollment_id": eid, "alias": "new"})
		if resp.Status != http.StatusNoContent {
			t.Fatalf("approve: %d %s", resp.Status, resp.Body)
		}
		ex := a.Approved(s2.DeviceCode)
		if ex.ReplacesMachineID != "" {
			t.Fatal("URL parameter selected a replacement")
		}
		sig := cptest.SignConfirm(t, a.Priv, s2, a.Pub, protocol.DecisionAccept, ex.Tenant.ID, ex.OwnerUserID)
		conf := cptest.Body[wire.EnrollmentConfirmResponse](t, a.Confirm(s2.DeviceCode, protocol.DecisionAccept, sig), "enrollment.confirm.response")
		if conf.MachineID == c.MachineID || h.MachineCount() != 2 {
			t.Fatalf("URL parameter replaced the machine: %+v", conf)
		}
		// An unknown body field is refused outright.
		if resp := alice.Do(http.MethodPost, "/v1/enrollments/approve", map[string]string{"user_code": "x", "tenant_id": aliceTenant, "replaces": c.MachineID}); resp.Status != http.StatusBadRequest {
			t.Fatalf("unknown field: %d", resp.Status)
		}
	})
	t.Run("replacement keeps the machine, bumps key and epoch, resets continuity", func(t *testing.T) {
		h := cptest.New(t)
		b, _, user := signedIn(t, h, "idp", cptest.Alice.Subject)
		first := cptest.Enroll(t, b, h.NewEngine("192.0.2.60"), map[string]string{"alias": "nas"})
		before, _ := h.Core.DB.MachineByID(context.Background(), first.MachineID)
		a := h.NewEngine("192.0.2.61")
		second := cptest.Enroll(t, b, a, map[string]string{"replaces_machine_id": first.MachineID})
		m, _ := h.Core.DB.MachineByID(context.Background(), first.MachineID)
		tok, _ := protocol.DecodeBase64URL(second.ContinuityToken)
		if second.MachineID != first.MachineID || second.KeyVersion != 2 || m.KeyVersion != 2 ||
			!bytes.Equal(m.PublicKey, a.Pub) || m.Alias != "nas" || m.PolicyEpoch != before.PolicyEpoch+1 ||
			!bytes.Equal(m.ContinuityCurHash, sha(tok)) || m.ContinuityPendingHash != nil || h.MachineCount() != 1 {
			t.Fatalf("after replacement: %+v %+v", second, m)
		}
		evs, _ := h.Core.DB.AuditEvents(context.Background(), audit.MachineKeyReplaced)
		if len(evs) != 1 || evs[0].ActorID != user || evs[0].MachineID != first.MachineID {
			t.Fatalf("audit %+v", evs)
		}
	})
	t.Run("replayed, expired and consumed codes", func(t *testing.T) {
		h := cptest.New(t)
		b, tenant, user := signedIn(t, h, "idp", cptest.Alice.Subject)
		a := h.NewEngine("192.0.2.70")
		s := a.Start()
		if resp := b.Approve(s.UserCode, tenant, nil); resp.Status != http.StatusNoContent {
			t.Fatal(resp.Status)
		}
		// A user code approves once.
		if resp := b.Approve(s.UserCode, tenant, nil); resp.Status != http.StatusNotFound {
			t.Fatalf("replayed user_code: %d", resp.Status)
		}
		// An unknown device code is refused.
		if resp := a.Exchange(protocol.EncodeBase64URL(make([]byte, 32))); resp.Error() != "bad_request" {
			t.Fatalf("unknown device_code: %s", resp.Body)
		}
		// Expired: 600 s after start.
		h.Clock.Advance(enroll.Lifetime)
		if resp := a.Exchange(s.DeviceCode); resp.Error() != "expired_token" {
			t.Fatalf("exchange after expiry: %s", resp.Body)
		}
		sig := cptest.SignConfirm(t, a.Priv, s, a.Pub, protocol.DecisionAccept, tenant, user)
		if resp := a.Confirm(s.DeviceCode, protocol.DecisionAccept, sig); resp.Error() != "expired_token" {
			t.Fatalf("confirm after expiry: %s", resp.Body)
		}
		if h.MachineCount() != 0 {
			t.Fatal("expired enrollment created a machine")
		}
		// An expired pending code cannot be approved.
		s2 := h.NewEngine("192.0.2.71").Start()
		h.Clock.Advance(enroll.Lifetime)
		b.Login("idp", cptest.Alice.Subject)
		if resp := b.Approve(s2.UserCode, tenant, nil); resp.Status != http.StatusNotFound {
			t.Fatalf("approve after expiry: %d", resp.Status)
		}
		// Confirming before approval is refused.
		a3 := h.NewEngine("192.0.2.72")
		s3 := a3.Start()
		if resp := a3.Confirm(s3.DeviceCode, protocol.DecisionAccept, cptest.SignConfirm(t, a3.Priv, s3, a3.Pub, protocol.DecisionAccept, tenant, user)); resp.Error() != "bad_request" {
			t.Fatalf("confirm while pending: %s", resp.Body)
		}
	})
	t.Run("polling faster than the interval → slow_down, +5 s", func(t *testing.T) {
		h := cptest.New(t)
		a := h.NewEngine("192.0.2.80")
		s := a.Start()
		if resp := a.Exchange(s.DeviceCode); resp.Error() != "authorization_pending" {
			t.Fatalf("first poll: %s", resp.Body)
		}
		// The problem carries no interval: the engine adds 5 s itself, and
		// the CP now expects 10 s between polls.
		if resp := a.Exchange(s.DeviceCode); resp.Error() != "slow_down" {
			t.Fatalf("fast poll: %s", resp.Body)
		}
		h.Clock.Advance(6 * time.Second)
		if resp := a.Exchange(s.DeviceCode); resp.Error() != "slow_down" {
			t.Fatalf("poll after 6 s with a 10 s interval: %s", resp.Body)
		}
		h.Clock.Advance(16 * time.Second)
		if resp := a.Exchange(s.DeviceCode); resp.Error() != "authorization_pending" {
			t.Fatalf("poll after the interval: %s", resp.Body)
		}
	})
}

func sha(b []byte) []byte {
	s := sha256.Sum256(b)
	return s[:]
}

func TestUserCodes(t *testing.T) {
	h := cptest.New(t)
	seen := map[string]bool{}
	for i := 0; i < 20; i++ {
		s := h.NewEngine(fmt.Sprintf("192.0.2.%d", 100+i)).Start()
		code, err := wire.NormalizeUserCode(s.UserCode)
		if err != nil || code != s.UserCode {
			t.Fatalf("code %q", s.UserCode)
		}
		seen[code] = true
	}
	// A dashed or otherwise unnormalised code is not the wire form: the
	// dashboard normalises what the person typed (wire.NormalizeUserCode).
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	for _, bad := range []string{"BCDF-GHJK", "bcdfghjk", "AAAAAAAA", "BCDFGHJ", "BCDFGHJKL"} {
		if r := b.Lookup(bad); r.Status != http.StatusBadRequest {
			t.Errorf("lookup %q: %d", bad, r.Status)
		}
	}
	if len(seen) < 20 {
		t.Fatalf("only %d distinct codes", len(seen))
	}
}
