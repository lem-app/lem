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

package admin_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/admin"
	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The sign-up allowlist (ADR-0006 §7.2, R-2; ADR-0007 §3.1, A-01), driven
// through the real `lem-control admin` command against a running core.

func count(t *testing.T, h *cptest.Harness, query string, args ...any) int {
	t.Helper()
	var n int
	if err := h.Core.DB.SQL().QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func audits(t *testing.T, h *cptest.Harness, typ audit.Type) []store.AuditRecord {
	t.Helper()
	evs, err := h.Core.DB.AuditEvents(context.Background(), typ)
	if err != nil {
		t.Fatal(err)
	}
	return evs
}

// signIn runs a whole sign-in as sub at issuer and returns the callback's
// response.
func signIn(b *cptest.Browser, issuer, sub string) *cptest.Response {
	b.H.T.Helper()
	return b.Callback(b.Authorize(b.StartLogin(issuer, ""), sub))
}

// refused checks that a sign-in as sub at issuer ended on a refusal page
// ("No access yet", or "No access" for a disabled user) and got no
// session.
func refused(t *testing.T, h *cptest.Harness, issuer, sub string) {
	t.Helper()
	b := h.NewBrowser()
	resp := signIn(b, issuer, sub)
	page := string(resp.Body)
	if resp.Status != http.StatusForbidden || !strings.Contains(page, "<h1>No access yet</h1>") && !strings.Contains(page, "<h1>No access</h1>") ||
		!strings.HasPrefix(resp.Header.Get("Content-Type"), "text/html") {
		t.Fatalf("SECURE: %s at %s was not refused: %d %s", sub, issuer, resp.Status, resp.Body)
	}
	// A self-hosted allowlist is not an invitation scheme, and the hosted
	// service is a public alpha: the page never says "invite".
	if strings.Contains(strings.ToLower(page), "invite") {
		t.Errorf("the refusal page talks of invitations: %s", page)
	}
	if b.Jar[cptestSession] != "" {
		t.Fatalf("SECURE: a refused sign-in of %s at %s got a session cookie", sub, issuer)
	}
	if st, _, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("SECURE: a refused sign-in of %s at %s: /v1/me %d", sub, issuer, st)
	}
}

const cptestSession = "__Host-lem_session"

func userOf(t *testing.T, b *cptest.Browser) string {
	t.Helper()
	st, _, id := b.Me()
	if st != http.StatusOK {
		t.Fatalf("/v1/me %d", st)
	}
	return id
}

// R-2 (ADR-0006 §7.2): with signup "allowlist", an identity no entry
// admits is refused at every provider, and nothing is written for it: no
// user, tenant, membership or session, only the bounded refusal event.
func TestR2RefusedSignUpWritesNothing(t *testing.T) {
	h := cptest.New(t, cptest.WithAllowlist)
	refused(t, h, "idp", cptest.Alice.Subject)
	refused(t, h, "gh", cptest.AliceGH.Login)
	refused(t, h, "other", cptest.Alice.Subject)
	for _, table := range []string{"users", "tenants", "memberships", "sessions", "allowlist"} {
		if n := count(t, h, `SELECT count(*) FROM `+table); n != 0 {
			t.Errorf("SECURE: a refused sign-up wrote %d rows to %s", n, table)
		}
	}
	if n := len(audits(t, h, audit.UserCreated)); n != 0 {
		t.Errorf("SECURE: %d user.created events", n)
	}
	if evs := audits(t, h, audit.SignUpRefused); len(evs) != 3 || evs[0].Reason != "not_invited" || evs[0].ActorID != "" {
		t.Errorf("refusals audited as %+v", evs)
	}

	// A refusal changes nothing in the browser either: a session it already
	// holds (another, allowed user's) stays live.
	h.MustAdmin("allow", "idp", cptest.Bob.Email)
	b := h.NewBrowser()
	b.Login("idp", cptest.Bob.Subject)
	bob := userOf(t, b)
	if resp := signIn(b, "idp", cptest.Alice.Subject); resp.Status != http.StatusForbidden {
		t.Fatalf("SECURE: alice: %d", resp.Status)
	}
	if got := userOf(t, b); got != bob {
		t.Fatalf("the browser is now %s, not bob %s", got, bob)
	}
}

// R-2: an allowed identity signs in, by an email entry (normalised, bound
// at its first match) or an (iss, sub) entry copied from a refusal.
func TestR2AllowAdmits(t *testing.T) {
	h := cptest.New(t, cptest.WithAllowlist)
	if out := h.MustAdmin("allow", "idp", "Alice@Example.TEST"); !strings.Contains(out, "allowed: idp alice@example.test") {
		t.Fatalf("allow: %s", out)
	}
	if out := h.MustAdmin("allow", "idp", "alice@example.test"); !strings.Contains(out, "already allowed") {
		t.Fatalf("second allow: %s", out)
	}
	a := h.NewBrowser()
	a.Login("idp", cptest.Alice.Subject)
	alice := userOf(t, a)

	// The owner's bootstrap: a refused sign-in logs its (iss, sub); the
	// owner allows exactly that.
	refused(t, h, "gh", cptest.BobGH.Login)
	bobSub := strconv.FormatInt(cptest.BobGH.ID, 10)
	h.MustAdmin("allow", "gh", h.GitHub.URL(), bobSub)
	g := h.NewBrowser()
	g.Login("gh", cptest.BobGH.Login)
	bob := userOf(t, g)

	// The issuer may be written as the configuration would canonicalise it;
	// any other issuer for the provider is refused.
	if code, _, errb := h.Admin("allow", "gh", h.GitHub.URL()+"/", bobSub); code != admin.ExitOK {
		t.Fatalf("canonical spelling: %d %s", code, errb)
	}
	if code, _, _ := h.Admin("allow", "gh", h.IdP.Issuer(), "x"); code != admin.ExitUsage {
		t.Fatalf("SECURE: another provider's issuer accepted for gh: %d", code)
	}

	list := h.MustAdmin("list")
	for _, want := range []string{"alice@example.test", cptest.Alice.Subject, alice, bobSub, bob, `signup "allowlist"`, "2 entries"} {
		if !strings.Contains(list, want) {
			t.Errorf("list lacks %q:\n%s", want, list)
		}
	}
	if evs := audits(t, h, audit.AllowlistAdded); len(evs) != 2 || evs[0].Reason != "email" || evs[1].Reason != "subject" {
		t.Errorf("allowlist.added %+v", evs)
	}
	if evs := audits(t, h, audit.AllowlistBound); len(evs) != 1 || evs[0].ActorID != alice || evs[0].Entry == "" {
		t.Errorf("allowlist.bound %+v", evs)
	}
	for _, e := range audits(t, h, "") {
		if strings.Contains(e.Reason+e.Entry+e.ActorID, "example.test") {
			t.Errorf("an email reached the audit table: %+v", e)
		}
	}
}

// A-01 (ADR-0007 §4.1): entries are per provider and email entries only at
// trusted issuers, for verified addresses; an email entry is bound to the
// (iss, sub) of its first match by a conditional update.
func TestA01AllowlistBinding(t *testing.T) {
	t.Run("an email entry is for its provider only", func(t *testing.T) {
		h := cptest.New(t, cptest.WithAllowlist)
		h.MustAdmin("allow", "gh", cptest.Alice.Email)
		// The OIDC Alice asserts the same verified address.
		refused(t, h, "idp", cptest.Alice.Subject)
		h.NewBrowser().Login("gh", cptest.AliceGH.Login)
	})

	t.Run("an email entry at an issuer not trusted for email matches nothing", func(t *testing.T) {
		h := cptest.New(t, cptest.WithAllowlist)
		if code, _, errb := h.Admin("allow", "other", cptest.Alice.Email); code != admin.ExitUsage ||
			!strings.Contains(errb, "email_verified_trusted") {
			t.Fatalf("SECURE: an email entry at an untrusted issuer was accepted: %d %s", code, errb)
		}
		// One made while the issuer was trusted (the flag since removed).
		if _, _, _, err := h.Core.DB.AddAllowEntry(t.Context(), store.AllowEntry{
			ID: "al_X", Issuer: h.Other.Issuer(), Email: cptest.Alice.Email,
		}, h.Clock.Now()); err != nil {
			t.Fatal(err)
		}
		refused(t, h, "other", cptest.Alice.Subject)
	})

	t.Run("bound to the account: its email may change, another account with the address is refused", func(t *testing.T) {
		h := cptest.New(t, cptest.WithAllowlist)
		h.MustAdmin("allow", "gh", cptest.Alice.Email)
		b := h.NewBrowser()
		b.Login("gh", cptest.AliceGH.Login)
		alice := userOf(t, b)
		// Alice changes her primary email at GitHub: still Alice.
		moved := cptest.AliceGH
		moved.Emails = []oidctest.GitHubEmail{{Email: "alice@new.example.test", Primary: true, Verified: true}}
		h.GitHub.AddUser(moved)
		b2 := h.NewBrowser()
		b2.Login("gh", cptest.AliceGH.Login)
		if got := userOf(t, b2); got != alice {
			t.Fatalf("after an email change: user %s, want %s", got, alice)
		}
		// A new account given the old address is someone else.
		h.GitHub.AddUser(oidctest.GitHubUser{ID: 777, Login: "mallory-gh",
			Emails: []oidctest.GitHubEmail{{Email: cptest.Alice.Email, Primary: true, Verified: true}}})
		refused(t, h, "gh", "mallory-gh")
		if n := count(t, h, `SELECT count(*) FROM users`); n != 1 {
			t.Fatalf("SECURE: %d users", n)
		}
	})

	t.Run("an unverified or sanitised email matches nothing", func(t *testing.T) {
		h := cptest.New(t, cptest.WithAllowlist)
		h.MustAdmin("allow", "idp", "carol@example.test")
		h.MustAdmin("allow", "idp", "dave@example.test")
		h.MustAdmin("allow", "gh", "bob@old.example.test")
		h.IdP.AddUser(oidctest.User{Subject: "carol-sub", Email: "carol@example.test", EmailVerified: false})
		refused(t, h, "idp", "carol-sub")
		// Verified, but sanitising changes it (an invisible character): what is
		// left is not the address the provider verified.
		dave := "dave\u200b@example.test"
		if wire.SanitizeText(dave, 254) == dave {
			t.Fatal("fixture: sanitising leaves the address unchanged")
		}
		h.IdP.AddUser(oidctest.User{Subject: "dave-sub", Email: dave, EmailVerified: true})
		refused(t, h, "idp", "dave-sub")
		// GitHub: verified but not the primary address.
		refused(t, h, "gh", cptest.BobGH.Login)
	})

	t.Run("two concurrent first sign-ins bind once", func(t *testing.T) {
		h := cptest.New(t, cptest.WithAllowlist)
		db := h.Core.DB
		for round := range 5 {
			email := fmt.Sprintf("race%d@example.test", round)
			h.MustAdmin("allow", "idp", email)
			const n = 8
			var wg sync.WaitGroup
			var mu sync.Mutex
			admitted := 0
			for i := range n {
				wg.Add(1)
				go func() {
					defer wg.Done()
					sub := fmt.Sprintf("r%d-%d", round, i)
					_, _, _, err := db.SignInUser(context.Background(), store.Identity{
						Issuer: h.IdP.Issuer(), Subject: sub, Email: email, EmailVerified: true,
					}, store.Admission{EmailTrusted: true}, "u_"+sub, "t_"+sub, "Personal", h.Clock.Now())
					switch {
					case err == nil:
						mu.Lock()
						admitted++
						mu.Unlock()
					case err != store.ErrNotInvited:
						t.Error(err)
					}
				}()
			}
			wg.Wait()
			if admitted != 1 {
				t.Fatalf("SECURE: round %d: %d concurrent first sign-ins were admitted by one email entry", round, admitted)
			}
		}
	})
}

// R-2: `disallow` disables the account and removes its entries: the next
// request is unauthenticated, the server's sweep revokes the sessions and
// tells the live side, sign-out still works, a new sign-in is refused, and
// a fresh `allow` admits the same account again.
func TestR2Disallow(t *testing.T) {
	var heard []string
	var mu sync.Mutex
	h := cptest.New(t, cptest.WithAllowlist, func(su *cptest.Setup) {
		su.Server.OnSessionRevoked = func(_ context.Context, s store.Session) {
			mu.Lock()
			heard = append(heard, s.SID)
			mu.Unlock()
		}
	})
	h.MustAdmin("allow", "idp", cptest.Alice.Email)
	one, two := h.NewBrowser(), h.NewBrowser()
	one.Login("idp", cptest.Alice.Subject)
	two.Login("idp", cptest.Alice.Subject)
	alice := userOf(t, one)

	out := h.MustAdmin("disallow", "idp", cptest.Alice.Email)
	if !strings.Contains(out, "disabled user "+alice) {
		t.Fatalf("disallow: %s", out)
	}
	for _, b := range []*cptest.Browser{one, two} {
		if st, _, _ := b.Me(); st != http.StatusUnauthorized {
			t.Fatalf("SECURE: a disallowed user's session: /v1/me %d", st)
		}
	}
	if n, err := h.Core.Auth.SweepSessions(t.Context()); err != nil || n != 2 || len(heard) != 2 {
		t.Fatalf("SECURE: the sweep ended %d sessions (%v), the live side heard %v", n, err, heard)
	}
	// Signing out is never refused.
	if resp := one.Do(http.MethodPost, "/auth/logout", nil); resp.Status != http.StatusNoContent {
		t.Fatalf("logout: %d %s", resp.Status, resp.Body)
	}
	refused(t, h, "idp", cptest.Alice.Subject)
	if n := len(audits(t, h, audit.UserDisabled)); n != 1 {
		t.Fatalf("user.disabled events: %d", n)
	}

	// An email entry never brings a disallowed account back (review
	// signup-allowlist-1, M1): it does not bind to a disabled user.
	h.MustAdmin("allow", "idp", cptest.Alice.Email)
	refused(t, h, "idp", cptest.Alice.Subject)
	// Only its (iss, sub) does, in the operator's command.
	if out := h.MustAdmin("allow", "idp", h.IdP.Issuer(), cptest.Alice.Subject); !strings.Contains(out, "enabled user "+alice) {
		t.Fatalf("allow by (iss, sub): %s", out)
	}
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	if got := userOf(t, b); got != alice {
		t.Fatalf("re-allowed: user %s, want %s", got, alice)
	}
	if n := len(audits(t, h, audit.UserEnabled)); n != 1 {
		t.Fatalf("user.enabled events: %d", n)
	}

	if code, _, errb := h.Admin("disallow", "idp", "nobody@example.test"); code != admin.ExitError || !strings.Contains(errb, "no entry") {
		t.Fatalf("disallow of nobody: %d %s", code, errb)
	}
}

// Review signup-allowlist-1, M1: `disallow` sticks. Sign-in never changes
// a user's status, and an email entry never binds to a disabled user, so
// no entry left over (or added later) undoes a disallow; only `allow
// <provider> <issuer> <subject>` brings the account back.
func TestM1DisallowSticks(t *testing.T) {
	for _, order := range []string{"email entry first", "(iss, sub) entry first"} {
		t.Run("allowed both ways, disallowed by (iss, sub): "+order, func(t *testing.T) {
			h := cptest.New(t, cptest.WithAllowlist)
			byEmail := []string{"allow", "idp", cptest.Alice.Email}
			bySub := []string{"allow", "idp", h.IdP.Issuer(), cptest.Alice.Subject}
			if order == "email entry first" {
				h.MustAdmin(byEmail...)
				h.MustAdmin(bySub...)
			} else {
				h.MustAdmin(bySub...)
				h.MustAdmin(byEmail...)
			}
			b := h.NewBrowser()
			b.Login("idp", cptest.Alice.Subject) // matched by its (iss, sub): the email entry stays unbound
			h.MustAdmin("disallow", "idp", h.IdP.Issuer(), cptest.Alice.Subject)
			refused(t, h, "idp", cptest.Alice.Subject)
			if st, _, _ := b.Me(); st != http.StatusUnauthorized {
				t.Fatalf("SECURE: the disallowed session: /v1/me %d", st)
			}
			if n := count(t, h, `SELECT count(*) FROM users WHERE status = 'active'`); n != 0 {
				t.Fatalf("SECURE: a disallowed user is active again (%d)", n)
			}
		})
	}

	t.Run("a disallowed user whose address becomes another unbound entry's is refused", func(t *testing.T) {
		h := cptest.New(t, cptest.WithAllowlist)
		h.MustAdmin("allow", "idp", cptest.Alice.Email)
		h.MustAdmin("allow", "idp", "carol@example.test") // meant for Carol, not yet used
		h.NewBrowser().Login("idp", cptest.Alice.Subject)
		h.MustAdmin("disallow", "idp", cptest.Alice.Email)
		moved := cptest.Alice
		moved.Email = "carol@example.test"
		h.IdP.AddUser(moved)
		refused(t, h, "idp", cptest.Alice.Subject)
		// Carol's entry is still hers.
		h.IdP.AddUser(oidctest.User{Subject: "carol-sub", Email: "carol@example.test", EmailVerified: true})
		if resp := signIn(h.NewBrowser(), "idp", "carol-sub"); resp.Status != http.StatusFound {
			t.Fatalf("SECURE: the disallowed account took Carol's entry: her sign-in got %d", resp.Status)
		}
		if n := count(t, h, `SELECT count(*) FROM users WHERE status = 'active'`); n != 1 {
			t.Fatalf("SECURE: %d active users", n)
		}
	})

	t.Run("disallow by email of an account admitted by its (iss, sub) names that account", func(t *testing.T) {
		h := cptest.New(t, cptest.WithAllowlist)
		h.MustAdmin("allow", "idp", h.IdP.Issuer(), cptest.Alice.Subject)
		h.MustAdmin("allow", "idp", cptest.Alice.Email)
		h.NewBrowser().Login("idp", cptest.Alice.Subject)
		out := h.MustAdmin("disallow", "idp", cptest.Alice.Email)
		want := "lem-control admin disallow idp " + h.IdP.Issuer() + " " + cptest.Alice.Subject
		if !strings.Contains(out, want) || strings.Contains(out, "no account had signed in") {
			t.Fatalf("SECURE: disallow by email did not name the live account (%q):\n%s", want, out)
		}
		// With no email entry at all, the same: exit 1, and the line to run.
		code, out, errb := h.Admin("disallow", "idp", cptest.Alice.Email)
		if code != admin.ExitError || !strings.Contains(out+errb, want) {
			t.Fatalf("SECURE: second disallow by email: %d\n%s%s", code, out, errb)
		}
	})
}

// Review signup-allowlist-1, S3: an enrollment approved before `disallow`
// cannot be confirmed after it: the approver is no longer active, so the
// confirm is refused and no machine joins the tenant.
func TestApprovalOfADisallowedUserCannotBeConfirmed(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	_, tenant, _ := b.Me()
	a := h.NewEngine("192.0.2.10")
	s := a.Start()
	if resp := b.Approve(s.UserCode, tenant, nil); resp.Status != http.StatusNoContent {
		t.Fatalf("approve: %d %s", resp.Status, resp.Body)
	}
	ex := a.Approved(s.DeviceCode)
	h.MustAdmin("disallow", "idp", h.IdP.Issuer(), cptest.Alice.Subject)
	sig := cptest.SignConfirm(t, a.Priv, s, a.Pub, protocol.DecisionAccept, ex.Tenant.ID, ex.OwnerUserID)
	if resp := a.Confirm(s.DeviceCode, protocol.DecisionAccept, sig); resp.Status == http.StatusOK || resp.Error() != "access_denied" {
		t.Fatalf("SECURE: a disallowed approver's enrollment was confirmed: %d %s", resp.Status, resp.Body)
	}
	if n := h.MachineCount(); n != 0 {
		t.Fatalf("SECURE: %d machines", n)
	}
}

// Review signup-allowlist-1, S2: an email entry is compared with ASCII
// letters lower-cased and nothing else folded: the Kelvin sign (U+212A),
// which Unicode lower-cases to "k", does not match an entry for "k".
func TestEmailNormalisationIsASCIIOnly(t *testing.T) {
	h := cptest.New(t, cptest.WithAllowlist)
	h.MustAdmin("allow", "idp", "kate@example.test")
	kelvin := "Kate@example.test"
	if wire.SanitizeText(kelvin, 254) != kelvin {
		t.Fatal("fixture: sanitising changes the Kelvin address")
	}
	h.IdP.AddUser(oidctest.User{Subject: "kelvin-sub", Email: kelvin, EmailVerified: true})
	refused(t, h, "idp", "kelvin-sub")
	h.IdP.AddUser(oidctest.User{Subject: "kate-sub", Email: "KATE@Example.TEST", EmailVerified: true})
	h.NewBrowser().Login("idp", "kate-sub")
}

// With signup "open" anyone signs in, and `disallow` still bans an account
// (by its (iss, sub): it has no entry) until it is allowed again.
func TestOpenSignUpAndBan(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Bob.Subject)
	bob := userOf(t, b)
	if list := h.MustAdmin("list"); !strings.Contains(list, "users no entry admits") || !strings.Contains(list, bob) {
		t.Fatalf("list:\n%s", list)
	}
	h.MustAdmin("disallow", "idp", h.IdP.Issuer(), cptest.Bob.Subject)
	if st, _, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("SECURE: banned bob: /v1/me %d", st)
	}
	resp := signIn(h.NewBrowser(), "idp", cptest.Bob.Subject)
	if resp.Status != http.StatusForbidden || !strings.Contains(string(resp.Body), "<h1>No access</h1>") {
		t.Fatalf("SECURE: banned bob signed in: %d %s", resp.Status, resp.Body)
	}
	h.NewBrowser().Login("idp", cptest.Alice.Subject) // open: no entry needed
	h.MustAdmin("allow", "idp", h.IdP.Issuer(), cptest.Bob.Subject)
	h.NewBrowser().Login("idp", cptest.Bob.Subject)
}

// The refusal events are bounded: any account at a provider can cause
// one, so only the newest audit.MaxSignUpRefusals stay.
func TestSignUpRefusalsAreBounded(t *testing.T) {
	h := cptest.New(t, cptest.WithAllowlist)
	db := h.Core.DB
	for i := range 10 {
		if err := db.RecordSignUpRefused(t.Context(), audit.Event{Type: audit.SignUpRefused, Reason: "not_invited",
			ClientIP: fmt.Sprintf("192.0.2.%d", i)}, 3); err != nil {
			t.Fatal(err)
		}
	}
	evs := audits(t, h, audit.SignUpRefused)
	if len(evs) != 3 || evs[0].ClientIP != "192.0.2.7" || evs[2].ClientIP != "192.0.2.9" {
		t.Fatalf("SECURE: refusals kept: %+v", evs)
	}
	if err := db.Record(t.Context(), audit.Event{Type: audit.UserCreated}); err != nil {
		t.Fatal(err)
	}
	if err := db.RecordSignUpRefused(t.Context(), audit.Event{Type: audit.SignUpRefused}, 1); err != nil {
		t.Fatal(err)
	}
	if len(audits(t, h, audit.SignUpRefused)) != 1 || len(audits(t, h, audit.UserCreated)) != 1 {
		t.Fatal("trimming refusals touched other events")
	}
	if audit.MaxSignUpRefusals > 10_000 {
		t.Fatalf("the bound is %d", audit.MaxSignUpRefusals)
	}
}

// The restore steps of ADR-0006 §9.1.
func TestRestoreCommands(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, b, h.NewEngine("192.0.2.10"))
	before, err := h.Core.DB.MachineByID(t.Context(), m.ID)
	if err != nil {
		t.Fatal(err)
	}

	if out := h.MustAdmin("revoke-sessions", "--all"); !strings.Contains(out, "revoked 1 sessions") {
		t.Fatalf("revoke-sessions: %s", out)
	}
	if st, _, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("SECURE: a session outlived revoke-sessions --all: %d", st)
	}
	if out := h.MustAdmin("raise-epochs", "--by", "1000"); !strings.Contains(out, "of 1 machines by 1000") || !strings.Contains(out, "next connect") {
		t.Fatalf("raise-epochs: %s", out)
	}
	after, _ := h.Core.DB.MachineByID(t.Context(), m.ID)
	if after.PolicyEpoch != before.PolicyEpoch+1000 {
		t.Fatalf("epoch %d → %d", before.PolicyEpoch, after.PolicyEpoch)
	}
	h.MustAdmin("revoke-machine", m.ID)
	if got, _ := h.Core.DB.MachineByID(t.Context(), m.ID); got.Status != "revoked" {
		t.Fatalf("machine %s", got.Status)
	}
	if out := h.MustAdmin("revoke-machine", m.ID); !strings.Contains(out, "already removed") {
		t.Fatalf("second revoke-machine: %s", out)
	}
	if evs := audits(t, h, audit.EpochRaised); len(evs) != 1 || evs[0].MachineID != m.ID {
		t.Fatalf("epoch events %+v", evs)
	}

	for _, args := range [][]string{
		{}, {"frobnicate"}, {"revoke-sessions"}, {"revoke-sessions", "--some"}, {"raise-epochs", "--by", "0"},
		{"raise-epochs", "--by", "1000001"}, {"raise-epochs", "--by", "x"}, {"revoke-machine", "not-an-id"},
		{"allow", "nope", "a@example.test"}, {"allow", "idp", "not an email"}, {"allow", "idp", h.IdP.Issuer(), "has space"},
		{"list", "extra"},
	} {
		if code, _, _ := h.Admin(args...); code != admin.ExitUsage {
			t.Errorf("admin %q: exit %d, want %d", args, code, admin.ExitUsage)
		}
	}
	if code, _, _ := h.Admin("revoke-machine", "m_01JDX5Q0Z8K3M4N5P6R7S8T9T1"); code != admin.ExitError {
		t.Errorf("revoke-machine of an unknown machine: %d", code)
	}
}

// The owner's other bootstrap (ADR-0006 §15, R2.9): allow before the
// server has ever run. The command creates and migrates the database, and
// the server then opens it as its own.
func TestAllowBeforeTheServerRuns(t *testing.T) {
	h := cptest.New(t)
	raw, err := os.ReadFile(h.ConfigFile())
	if err != nil {
		t.Fatal(err)
	}
	var cfg map[string]any
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(t.TempDir(), "fresh.db")
	cfg["database_path"] = dbPath
	raw, _ = json.Marshal(cfg)
	path := filepath.Join(t.TempDir(), "cp.json")
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	env := func(k string) (string, bool) { return path, k == "LEM_CONFIG" }
	var out, errb strings.Builder
	if code := admin.Main(t.Context(), []string{"allow", "idp", "owner@example.test"}, env, os.ReadFile, &out, &errb, nil); code != admin.ExitOK {
		t.Fatalf("exit %d: %s%s", code, out.String(), errb.String())
	}
	db, err := store.Open(t.Context(), dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if es, err := db.Allowlist(t.Context()); err != nil || len(es) != 1 || es[0].Email != "owner@example.test" {
		t.Fatalf("entries %+v %v", es, err)
	}
	if fi, err := os.Stat(dbPath); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("database mode %v %v", fi, err)
	}
}

// The command opens its own handle on the server's database while the
// server writes to it: the busy timeout and immediate transactions queue
// the two instead of failing either.
func TestAdminBesideARunningServer(t *testing.T) {
	h := cptest.New(t, cptest.WithAllowlist)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			_ = h.Core.DB.Record(context.Background(), audit.Event{Type: audit.SignInFailed, Reason: "state"})
			time.Sleep(time.Millisecond)
		}
	}()
	for i := range 20 {
		h.MustAdmin("allow", "idp", fmt.Sprintf("u%d@example.test", i))
	}
	close(stop)
	wg.Wait()
	if n := count(t, h, `SELECT count(*) FROM allowlist`); n != 20 {
		t.Fatalf("%d entries", n)
	}
}

// ADR-0006 §9.1 step 2: a restore installs a fresh permit-signing key, so
// that whatever key the snapshot held (one withdrawn later as suspect
// included) never signs again. new-permit-key replaces the file with a whole
// Ed25519 key, mode 0600, keeps no copy of the old one, and the next start
// withdraws the old key and raises every machine's epoch by 1 (L21).
func TestNewPermitKey(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, b, h.NewEngine("192.0.2.10"))
	ctx := t.Context()
	before, err := h.Core.DB.MachineByID(ctx, m.ID)
	if err != nil {
		t.Fatal(err)
	}
	keys, err := h.Core.DB.SigningKeys(ctx)
	if err != nil || len(keys) != 1 {
		t.Fatalf("keys %+v %v", keys, err)
	}
	path := h.Core.Config.PermitKeyFile
	old, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	out := h.MustAdmin("new-permit-key")
	now, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(now) == string(old) {
		t.Fatal("SECURE: new-permit-key left the old key in the file")
	}
	if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("SECURE: the new key file's mode: %v %v", fi, err)
	}
	if left, _ := filepath.Glob(path + "*"); len(left) != 1 {
		t.Fatalf("SECURE: files beside the key: %v (no copy of the old key may stay)", left)
	}
	// The next start of the server: the new key becomes the active one.
	s, withdrawn, err := signing.Load(ctx, path, cptest.Origin, h.Core.DB, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "kid "+s.KID()) || !strings.Contains(out, "stopped") {
		t.Fatalf("output: %s", out)
	}
	if len(withdrawn) != 1 || withdrawn[0] != keys[0].KID || s.KID() == keys[0].KID {
		t.Fatalf("SECURE: the old key %s was not withdrawn: withdrawn %v, active %s", keys[0].KID, withdrawn, s.KID())
	}
	after, _ := h.Core.DB.MachineByID(ctx, m.ID)
	if after.PolicyEpoch != before.PolicyEpoch+1 {
		t.Fatalf("epoch %d → %d", before.PolicyEpoch, after.PolicyEpoch)
	}
	if code, _, _ := h.Admin("new-permit-key", "extra"); code != admin.ExitUsage {
		t.Errorf("new-permit-key extra: exit %d", code)
	}
}

// The drill's integrity check (ADR-0006 §9.1): ok on the server's
// database; refused, and nothing created, for a database that is not there
// (opening would make an empty one, which would pass).
func TestCheck(t *testing.T) {
	h := cptest.New(t)
	if out := h.MustAdmin("check"); !strings.Contains(out, "integrity_check: ok") {
		t.Fatalf("check: %s", out)
	}
	raw, err := os.ReadFile(h.ConfigFile())
	if err != nil {
		t.Fatal(err)
	}
	var cfg map[string]any
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(t.TempDir(), "missing.db")
	cfg["database_path"] = missing
	raw, _ = json.Marshal(cfg)
	path := filepath.Join(t.TempDir(), "cp.json")
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	env := func(k string) (string, bool) { return path, k == "LEM_CONFIG" }
	var out, errb strings.Builder
	if code := admin.Main(t.Context(), []string{"check"}, env, os.ReadFile, &out, &errb, nil); code != admin.ExitError {
		t.Fatalf("check of a missing database: exit %d: %s%s", code, out.String(), errb.String())
	}
	if _, err := os.Stat(missing); err == nil {
		t.Fatal("check created the database it was asked to check")
	}
}
