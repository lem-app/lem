// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/enroll"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func signedIn(t *testing.T, h *cptest.Harness, issuer string, sub string) (*cptest.Browser, string, string) {
	t.Helper()
	b := h.NewBrowser()
	b.Login(issuer, sub)
	_, tenant, user := b.Me()
	return b, tenant, user
}

func mustKey(t *testing.T) ed25519.PublicKey {
	t.Helper()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return pub
}

func sha(b []byte) []byte {
	s := sha256.Sum256(b)
	return s[:]
}

func helloOf(t *testing.T, b *cptest.Browser, rid string) wire.LinkHelloResponse {
	t.Helper()
	return cptest.Body[wire.LinkHelloResponse](t, b.Do(http.MethodGet, "/v1/links/"+rid, nil), "link.hello.response")
}

// From the dashboard: the browser opens a line, the machine starts with it, the browser checks
// the machine's message, claims it and replies, and the machine confirms the owner the reply named.
func TestAddFromTheDashboard(t *testing.T) {
	h := cptest.New(t)
	b, tenant, user := signedIn(t, h, "idp", cptest.Alice.Subject)
	rid, secret, open := b.OpenLine()
	if open.Status != http.StatusNoContent {
		t.Fatalf("open: %d %s", open.Status, open.Body)
	}
	h.Clock.Advance(time.Minute)
	a := h.NewEngine("192.0.2.1")
	c := a.StartLine(rid, secret)
	s := c.Start
	if raw, err := protocol.DecodeBase64URL(s.DeviceCode); err != nil || len(raw) != 32 || !strings.HasPrefix(s.EnrollmentID, "enr_") {
		t.Fatalf("start %+v", s)
	}
	// The ten minutes count from the line, not from the machine's start.
	if s.ExpiresIn != 540 || s.Interval != 1 {
		t.Fatalf("expires_in %d interval %d", s.ExpiresIn, s.Interval)
	}
	hello := helloOf(t, b, c.RID)
	keys, _ := protocol.DecodeBase64URL(hello.Keys)
	mk, err := protocol.ParseMachineKeys(keys)
	if err != nil || !mk.Enrolling() || !bytes.Equal(mk.Pub[:], a.Pub) || hello.MAC != protocol.EncodeBase64URL(c.Hello.MAC) {
		t.Fatalf("hello %+v (%v)", hello, err)
	}
	if r := a.Reply(s.DeviceCode); r.Error() != "authorization_pending" {
		t.Fatalf("reply before the browser's: %d %s", r.Status, r.Body)
	}
	if r := b.ReplyEnrol(c, devicetest.New(), protocol.LinkEnrol{MachineID: enroll.MachineIDOf(s.EnrollmentID), KeyVersion: 1, Owner: user, Tenant: tenant}); r.Error() != "conflict" {
		t.Fatalf("reply before the claim: %d %s", r.Status, r.Body)
	}
	cl := cptest.Body[wire.LinkClaimResponse](t, b.ClaimAs(c.RID, tenant, "laptop"), "link.claim.response")
	if cl.MachineID != enroll.MachineIDOf(s.EnrollmentID) || cl.KeyVersion != 1 || cl.Alias != "laptop" {
		t.Fatalf("claim %+v", cl)
	}
	if h.MachineCount() != 0 {
		t.Fatal("a machine exists before confirmation")
	}
	d := devicetest.New()
	if r := b.ReplyEnrol(c, d, protocol.LinkEnrol{MachineID: cl.MachineID, KeyVersion: 1, Owner: user, Tenant: tenant}); r.Status != http.StatusNoContent {
		t.Fatalf("reply: %d %s", r.Status, r.Body)
	}
	in, resp := c.Finish(t)
	conf := cptest.Body[wire.EnrollmentConfirmResponse](t, resp, "enrollment.confirm.response")
	if conf.MachineID != cl.MachineID || conf.KeyVersion != 1 || conf.Account != cptest.Alice.Email ||
		conf.Owner != (wire.Principal{Iss: cptest.Origin, Sub: user, Ten: tenant}) || in.Device != d.ID || in.Name != "Firefox on Linux" {
		t.Fatalf("confirm %+v, reply %+v", conf, in)
	}
	if len(conf.PermitAnchors) != 1 || conf.PermitAnchors[0].Kid != h.Core.Signer.KID() {
		t.Fatalf("anchors %v", conf.PermitAnchors)
	}
	m, err := h.Core.DB.MachineByPublicKey(context.Background(), a.Pub)
	if err != nil || m.ID != cl.MachineID || m.TenantID != tenant || m.OwnerUserID != user || m.Status != "active" {
		t.Fatalf("machine %+v %v", m, err)
	}
	tok, _ := protocol.DecodeBase64URL(conf.ContinuityToken)
	if !bytes.Equal(m.ContinuityCurHash, sha(tok)) {
		t.Fatal("continuity token not stored as its hash")
	}
	list := cptest.Body[wire.MachineListResponse](t, b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
	if len(list.Machines) != 1 || list.Machines[0].Alias != "laptop" || list.Machines[0].Status != "active" {
		t.Fatalf("list %+v", list)
	}
	sig := cptest.SignConfirm(t, a.Priv, s, a.Pub, protocol.DecisionAccept, tenant, user)
	if r := a.Confirm(s.DeviceCode, protocol.DecisionAccept, sig); r.Error() != "bad_request" {
		t.Fatalf("second confirm: %d %s", r.Status, r.Body)
	}
	if r := a.Reply(s.DeviceCode); r.Error() != "bad_request" {
		t.Fatalf("reply after confirm: %d %s", r.Status, r.Body)
	}
}

// From the landing page: the machine shows the link; whoever opens it, signed in, adds it.
func TestAddFromAShownLink(t *testing.T) {
	h := cptest.New(t)
	b, tenant, user := signedIn(t, h, "idp", cptest.Bob.Subject)
	a := h.NewEngine("192.0.2.2")
	c := a.StartShown()
	if c.Start.ExpiresIn != 600 {
		t.Fatalf("expires_in %d", c.Start.ExpiresIn)
	}
	helloOf(t, b, c.RID)
	cl := cptest.Body[wire.LinkClaimResponse](t, b.Claim(c.RID, tenant), "link.claim.response")
	if r := b.ReplyEnrol(c, devicetest.New(), protocol.LinkEnrol{MachineID: cl.MachineID, KeyVersion: 1, Owner: user, Tenant: tenant}); r.Status != http.StatusNoContent {
		t.Fatalf("reply: %d %s", r.Status, r.Body)
	}
	_, resp := c.Finish(t)
	// The terminal names the account as the service knows it: someone else's is plain to see.
	if conf := cptest.Body[wire.EnrollmentConfirmResponse](t, resp, "enrollment.confirm.response"); conf.Account != cptest.Bob.Email || conf.Owner.Sub != user {
		t.Fatalf("confirm %+v", conf)
	}
}

// A line copied by someone else works for whichever machine starts with it first, once, and only
// inside its ten minutes; the other run is told it was already used.
func TestALineWorksOnce(t *testing.T) {
	h := cptest.New(t)
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	rid, secret, _ := b.OpenLine()
	h.NewEngine("203.0.113.66").StartLine(rid, secret)
	legit := h.NewEngine("192.0.2.3")
	if r := legit.StartWith(legit.Ceremony(rid, secret, false), legit.Pub); r.Status != http.StatusConflict || r.Error() != "conflict" {
		t.Fatalf("second machine on one line: %d %s", r.Status, r.Body)
	}

	late, lateSecret, _ := b.OpenLine()
	h.Clock.Advance(enroll.Lifetime)
	a := h.NewEngine("192.0.2.4")
	if r := a.StartWith(a.Ceremony(late, lateSecret, false), a.Pub); r.Status != http.StatusNotFound {
		t.Fatalf("a line after ten minutes: %d %s", r.Status, r.Body)
	}
	// A token nobody opened is no line: the service cannot make one up for a machine to accept.
	never, neverSecret := cptest.NewRID()
	if r := a.StartWith(a.Ceremony(never, neverSecret, false), a.Pub); r.Status != http.StatusNotFound {
		t.Fatalf("a line never opened: %d %s", r.Status, r.Body)
	}
}

// A line for linking a browser or approving a machine that exists adds no new machine.
func TestALinkLineEnrollsNothing(t *testing.T) {
	h := cptest.New(t)
	b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	rid, secret := cptest.NewRID()
	if r := b.Do(http.MethodPost, "/v1/links", map[string]string{"rid": protocol.EncodeBase64URL(rid[:])}); r.Status != http.StatusNoContent {
		t.Fatalf("open: %d", r.Status)
	}
	a := h.NewEngine("192.0.2.5")
	if r := a.StartWith(a.Ceremony(rid, secret, false), a.Pub); r.Status != http.StatusNotFound {
		t.Fatalf("enrollment on a link line: %d %s", r.Status, r.Body)
	}
}

// A shown link goes to the first account that claims it; any other is told it is taken, and a
// line is its opener's alone.
func TestClaims(t *testing.T) {
	h := cptest.New(t)
	alice, aliceTenant, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
	bob, bobTenant, _ := signedIn(t, h, "idp", cptest.Bob.Subject)
	c := h.NewEngine("192.0.2.6").StartShown()
	first := bob.Claim(c.RID, bobTenant)
	if first.Status != http.StatusOK {
		t.Fatalf("claim: %d %s", first.Status, first.Body)
	}
	if r := alice.Claim(c.RID, aliceTenant); r.Status != http.StatusConflict || r.Error() != "conflict" {
		t.Fatalf("second account: %d %s", r.Status, r.Body)
	}
	if r := alice.Do(http.MethodGet, "/v1/links/"+c.RID, nil); r.Status != http.StatusNotFound {
		t.Fatalf("hello for another account once claimed: %d", r.Status)
	}
	if again := bob.Claim(c.RID, bobTenant); again.Status != http.StatusOK || !bytes.Equal(again.Body, first.Body) {
		t.Fatalf("the claimer again: %d %s", again.Status, again.Body)
	}

	rid, secret, _ := alice.OpenLine()
	line := h.NewEngine("192.0.2.7").StartLine(rid, secret)
	if r := bob.Do(http.MethodGet, "/v1/links/"+line.RID, nil); r.Status != http.StatusNotFound {
		t.Fatalf("another account's line hello: %d", r.Status)
	}
	if r := bob.Claim(line.RID, bobTenant); r.Status != http.StatusNotFound {
		t.Fatalf("another account's line claim: %d", r.Status)
	}
	// The machine's poll is not a browser's: a machine being added is answered by device code only.
	if r := h.NewEngine("192.0.2.8").Post("/v1/link/reply", map[string]string{"rid": line.RID}); r.Status != http.StatusNotFound {
		t.Fatalf("reply by rid for an enrollment: %d %s", r.Status, r.Body)
	}
	if r := h.NewEngine("192.0.2.8").Post("/v1/link/hello", map[string]string{"rid": line.RID, "kind": "machine",
		"keys": protocol.EncodeBase64URL(append(make([]byte, 32), 0, 1, 'm', 0, 0, 0, 1)), "mac": protocol.EncodeBase64URL(make([]byte, 32)), "sealed": protocol.EncodeBase64URL(make([]byte, 40))}); r.Status != http.StatusNotFound {
		t.Fatalf("a second hello for an enrollment: %d %s", r.Status, r.Body)
	}
}

// The control plane rebuilds M_confirm from its own rows: a machine signs only for the owner the
// browser named, and a host that put another owner in the claim gets no machine from it.
func TestConfirmBinding(t *testing.T) {
	other := func(t *testing.T) ed25519.PrivateKey {
		_, k, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	cases := map[string]func(t *testing.T, c *cptest.Ceremony, tenant, user string) string{
		"signed by another key": func(t *testing.T, c *cptest.Ceremony, tenant, user string) string {
			return cptest.SignConfirm(t, other(t), c.Start, c.Engine.Pub, protocol.DecisionAccept, tenant, user)
		},
		"key swapped after start": func(t *testing.T, c *cptest.Ceremony, tenant, user string) string {
			k := other(t)
			return cptest.SignConfirm(t, k, c.Start, k.Public().(ed25519.PublicKey), protocol.DecisionAccept, tenant, user)
		},
		"names another tenant": func(t *testing.T, c *cptest.Ceremony, _, user string) string {
			return cptest.SignConfirm(t, c.Engine.Priv, c.Start, c.Engine.Pub, protocol.DecisionAccept, "t_01ATTACKERTENANT0000000000", user)
		},
		"names another owner": func(t *testing.T, c *cptest.Ceremony, tenant, _ string) string {
			return cptest.SignConfirm(t, c.Engine.Priv, c.Start, c.Engine.Pub, protocol.DecisionAccept, tenant, "u_01SOMEONEELSE00000000000000")
		},
		"signed as reject, sent as accept": func(t *testing.T, c *cptest.Ceremony, tenant, user string) string {
			return cptest.SignConfirm(t, c.Engine.Priv, c.Start, c.Engine.Pub, protocol.DecisionReject, tenant, user)
		},
	}
	for name, sign := range cases {
		t.Run(name, func(t *testing.T) {
			h := cptest.New(t)
			b, tenant, user := signedIn(t, h, "idp", cptest.Alice.Subject)
			c := cptest.Claimed(t, b, h.NewEngine("192.0.2.9"), nil)
			resp := c.Engine.Confirm(c.Start.DeviceCode, protocol.DecisionAccept, sign(t, c, tenant, user))
			if resp.Status != http.StatusBadRequest || resp.Error() != "bad_request" {
				t.Fatalf("confirm: %d %s", resp.Status, resp.Body)
			}
			if h.MachineCount() != 0 {
				t.Fatal("machine created")
			}
			good := cptest.SignConfirm(t, c.Engine.Priv, c.Start, c.Engine.Pub, protocol.DecisionAccept, tenant, user)
			if resp := c.Engine.Confirm(c.Start.DeviceCode, protocol.DecisionAccept, good); resp.Status == http.StatusOK {
				t.Fatal("enrollment usable after a bad confirm")
			}
		})
	}
}

func TestEnrollmentHygiene(t *testing.T) {
	t.Run("key ever recorded: active, revoked → 409", func(t *testing.T) {
		h := cptest.New(t)
		b, _, _ := signedIn(t, h, "idp", cptest.Alice.Subject)
		first := h.NewEngine("192.0.2.5")
		cptest.Enroll(t, b, first)
		if resp := h.NewEngine("192.0.2.6").StartKey(first.Pub); resp.Status != http.StatusConflict {
			t.Fatalf("active key: %d", resp.Status)
		}
		if _, err := h.Core.DB.SQL().Exec(`UPDATE machines SET status = 'revoked'`); err != nil {
			t.Fatal(err)
		}
		if resp := h.NewEngine("192.0.2.9").StartKey(first.Pub); resp.Status != http.StatusConflict {
			t.Fatalf("revoked machine's key: %d", resp.Status)
		}
	})
	t.Run("a shown link's rid is used once", func(t *testing.T) {
		h := cptest.New(t)
		c := h.NewEngine("192.0.2.10").StartShown()
		rid, _ := protocol.DecodeBase64URL(c.RID)
		_, secret := cptest.NewRID()
		a := h.NewEngine("192.0.2.11")
		if r := a.StartWith(a.Ceremony([16]byte(rid), secret, true), a.Pub); r.Status != http.StatusConflict {
			t.Fatalf("a taken rid: %d %s", r.Status, r.Body)
		}
	})
	t.Run("small-order and malformed keys → 400", func(t *testing.T) {
		h := cptest.New(t)
		identity := append([]byte{1}, make([]byte, 31)...) // the neutral point, order 1
		order8, _ := hex.DecodeString("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a")
		for name, k := range map[string][]byte{"identity": identity, "order 8": order8, "short": make([]byte, 31)} {
			if resp := h.NewEngine("192.0.2.30").StartKey(k); resp.Status != http.StatusBadRequest {
				t.Errorf("%s: %d", name, resp.Status)
			}
		}
	})
	t.Run("11th start from one IPv4 address in an hour → 429", func(t *testing.T) {
		h := cptest.New(t)
		a := h.NewEngine("203.0.113.1")
		for i := 0; i < 10; i++ {
			if resp := a.StartKey(make([]byte, 5)); resp.Status != http.StatusBadRequest {
				t.Fatalf("start %d: %d", i+1, resp.Status)
			}
		}
		if resp := a.StartKey(mustKey(t)); resp.Status != http.StatusTooManyRequests {
			t.Fatalf("11th start: %d", resp.Status)
		}
		if resp := h.NewEngine("203.0.113.2").StartKey(mustKey(t)); resp.Status != http.StatusCreated {
			t.Fatalf("another address: %d", resp.Status)
		}
		h.Clock.Advance(time.Hour + time.Second)
		if resp := a.StartKey(mustKey(t)); resp.Status != http.StatusCreated {
			t.Fatalf("an hour later: %d", resp.Status)
		}
	})
	t.Run("4th pending start → 429", func(t *testing.T) {
		h := cptest.New(t)
		for i := 0; i < 3; i++ {
			h.NewEngine("203.0.113.9").StartShown()
		}
		if resp := h.NewEngine("203.0.113.9").StartKey(mustKey(t)); resp.Status != http.StatusTooManyRequests || resp.Error() != "rate_limited" {
			t.Fatalf("4th pending: %d %s", resp.Status, resp.Body)
		}
		h.Clock.Advance(enroll.Lifetime + time.Second)
		if resp := h.NewEngine("203.0.113.9").StartKey(mustKey(t)); resp.Status != http.StatusCreated {
			t.Fatalf("after the others expired: %d", resp.Status)
		}
	})
	t.Run("expired: the machine's poll says so", func(t *testing.T) {
		h := cptest.New(t)
		a := h.NewEngine("192.0.2.12")
		c := a.StartShown()
		h.Clock.Advance(enroll.Lifetime)
		if r := a.Reply(c.Start.DeviceCode); r.Status != http.StatusNotFound {
			t.Fatalf("poll after ten minutes: %d %s", r.Status, r.Body)
		}
	})
}
