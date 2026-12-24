// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth_test

import (
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var aliceGHSub = strconv.FormatInt(cptest.AliceGH.ID, 10)

func startLink(t *testing.T, b *cptest.Browser, issuer string) string {
	t.Helper()
	resp := b.DoHeader(http.MethodGet, "/auth/link?issuer="+issuer+"&return_to=/settings", nil,
		http.Header{"Sec-Fetch-Site": {"same-origin"}})
	if resp.Status != http.StatusFound {
		t.Fatalf("link start: %d %s", resp.Status, resp.Body)
	}
	return resp.Location
}

func owner(t *testing.T, h *cptest.Harness, issuer, subject string) string {
	t.Helper()
	uid, _, err := h.Core.DB.IdentityOwner(t.Context(), issuer, subject)
	if err != nil {
		t.Fatal(err)
	}
	return uid
}

func identities(t *testing.T, h *cptest.Harness, uid string) int {
	t.Helper()
	ids, err := h.Core.DB.IdentitiesOfUser(t.Context(), uid)
	if err != nil {
		t.Fatal(err)
	}
	return len(ids)
}

func connected(t *testing.T, b *cptest.Browser) []string {
	t.Helper()
	return cptest.Body[wire.SessionListResponse](t, b.Do(http.MethodGet, "/v1/sessions", nil), "session.list.response").Connected
}

func count(t *testing.T, h *cptest.Harness, query string) int {
	t.Helper()
	var n int
	if err := h.Core.DB.SQL().QueryRowContext(t.Context(), query).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func noEmailInAudit(t *testing.T, h *cptest.Harness) {
	t.Helper()
	evs, err := h.Core.DB.AuditEvents(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range evs {
		if strings.Contains(e.Reason+e.Entry+e.ActorID+e.SessionSID, "example.test") {
			t.Errorf("an email reached the audit table: %+v", e)
		}
	}
}

// Alice at the OIDC provider, with GitHub connected from her session.
func linkedAlice(t *testing.T, h *cptest.Harness) (*cptest.Browser, string) {
	t.Helper()
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	_, _, uid := b.Me()
	if resp := b.Callback(b.Authorize(startLink(t, b, "gh"), cptest.AliceGH.Login)); resp.Status != http.StatusFound ||
		resp.Location != "/settings" {
		t.Fatalf("link callback: %d %s", resp.Status, resp.Body)
	}
	return b, uid
}

func TestLinkAProvider(t *testing.T) {
	h := cptest.New(t)
	b, alice := linkedAlice(t, h)
	if got := owner(t, h, h.GitHub.URL(), aliceGHSub); got != alice {
		t.Fatalf("the GitHub identity belongs to %q, want %q", got, alice)
	}
	if got := connected(t, b); !slices.Equal(got, []string{"idp", "gh"}) {
		t.Fatalf("connected %v", got)
	}
	gh := h.NewBrowser()
	gh.Login("gh", cptest.AliceGH.Login)
	if _, _, uid := gh.Me(); uid != alice {
		t.Fatalf("GitHub signs in to %s, want %s", uid, alice)
	}
	sl := cptest.Body[wire.SessionListResponse](t, gh.Do(http.MethodGet, "/v1/sessions", nil), "session.list.response")
	if sl.Provider != "GitHub" {
		t.Fatalf("a GitHub session says it signed in with %q", sl.Provider)
	}
	// A step-up of the GitHub session goes to GitHub and is accepted for its identity.
	gh.H.Clock.Advance(auth.StepUpMaxAge + 1)
	if loc := gh.StartStepUp(); !strings.HasPrefix(loc, h.GitHub.URL()) {
		t.Fatalf("the GitHub session's step-up goes to %s", loc)
	}
	gh.StepUp(cptest.AliceGH.Login)
	if evs, _ := h.Core.DB.AuditEvents(t.Context(), audit.IdentityLinked); len(evs) != 1 || evs[0].ActorID != alice ||
		evs[0].Reason != "gh" {
		t.Fatalf("link audit %+v", evs)
	}
	if n := count(t, h, `SELECT count(*) FROM users`); n != 1 {
		t.Fatalf("%d users", n)
	}
	noEmailInAudit(t, h)
}

// The link's callback attaches only in the session that started it: carried into another
// browser session (another user signed in meanwhile, or a cookie moved), it attaches nothing.
func TestLinkBoundToItsSession(t *testing.T) {
	h := cptest.New(t)
	alice := h.NewBrowser()
	alice.Login("idp", cptest.Alice.Subject)
	cb := alice.Authorize(startLink(t, alice, "gh"), cptest.BobGH.Login)
	bob := h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	_, _, bobID := bob.Me()
	bob.Jar[auth.PreauthCookie] = alice.Jar[auth.PreauthCookie]
	if resp := bob.Callback(cb); resp.Status != http.StatusBadRequest {
		t.Fatalf("a link completed in another session: %d %s", resp.Status, resp.Body)
	}
	if got := owner(t, h, h.GitHub.URL(), strconv.FormatInt(cptest.BobGH.ID, 10)); got != "" {
		t.Fatalf("the identity was attached to %s", got)
	}
	if n := identities(t, h, bobID); n != 1 {
		t.Fatalf("bob has %d identities", n)
	}
	evs, _ := h.Core.DB.AuditEvents(t.Context(), audit.IdentityLinkFailed)
	if len(evs) != 1 || evs[0].Reason != "session" {
		t.Fatalf("audit %+v", evs)
	}
}

// Login CSRF on the link callback: Mallory starts a link in her own session and has Alice's
// browser follow the callback. Alice's account must not get Mallory's identity, whether or not
// Alice has a link of her own under way.
func TestLinkCallbackCSRF(t *testing.T) {
	for _, pending := range []bool{false, true} {
		t.Run("victim with a link of her own under way: "+strconv.FormatBool(pending), func(t *testing.T) {
			h := cptest.New(t)
			mallory := h.NewBrowser()
			mallory.Login("idp", cptest.Bob.Subject)
			cb := mallory.Authorize(startLink(t, mallory, "gh"), cptest.BobGH.Login)
			victim := h.NewBrowser()
			victim.Login("idp", cptest.Alice.Subject)
			_, _, alice := victim.Me()
			if pending {
				startLink(t, victim, "gh")
			}
			if resp := victim.Callback(cb); resp.Status != http.StatusBadRequest {
				t.Fatalf("the victim's browser completed the attacker's link: %d %s", resp.Status, resp.Body)
			}
			if n := identities(t, h, alice); n != 1 {
				t.Fatalf("the victim has %d identities", n)
			}
			if got := owner(t, h, h.GitHub.URL(), strconv.FormatInt(cptest.BobGH.ID, 10)); got != "" {
				t.Fatalf("the attacker's identity was attached to %s", got)
			}
		})
	}
	t.Run("a foreign page cannot start a link", func(t *testing.T) {
		h := cptest.New(t)
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		resp := b.DoHeader(http.MethodGet, "/auth/link?issuer=gh", nil, http.Header{"Sec-Fetch-Site": {"cross-site"}})
		if resp.Status != http.StatusForbidden || resp.Location != "" {
			t.Fatalf("cross-site link start: %d %s", resp.Status, resp.Location)
		}
		body := string(resp.Body)
		if !strings.Contains(body, "connect a sign-in provider") || strings.Contains(body, "sign in</a>") ||
			strings.Contains(body, "/auth/link") || !strings.Contains(body, `href="/settings/account"`) {
			t.Fatalf("the refusal page: %s", body)
		}
	})
	t.Run("a link needs a session", func(t *testing.T) {
		h := cptest.New(t)
		resp := h.NewBrowser().DoHeader(http.MethodGet, "/auth/link?issuer=gh", nil, http.Header{"Sec-Fetch-Site": {"same-origin"}})
		if resp.Status != http.StatusUnauthorized {
			t.Fatalf("link without a session: %d %s", resp.Status, resp.Body)
		}
	})
}

func TestLinkAnIdentityThatIsSomeoneElses(t *testing.T) {
	h := cptest.New(t)
	bobGH := h.NewBrowser()
	bobGH.Login("gh", cptest.BobGH.Login)
	_, _, bob := bobGH.Me()
	alice := h.NewBrowser()
	alice.Login("idp", cptest.Alice.Subject)
	_, _, aliceID := alice.Me()
	resp := alice.Callback(alice.Authorize(startLink(t, alice, "gh"), cptest.BobGH.Login))
	if resp.Status != http.StatusConflict || !strings.Contains(string(resp.Body), "already signs in to another Lem account") {
		t.Fatalf("linking another account's identity: %d %s", resp.Status, resp.Body)
	}
	if got := owner(t, h, h.GitHub.URL(), strconv.FormatInt(cptest.BobGH.ID, 10)); got != bob {
		t.Fatalf("the identity moved to %s", got)
	}
	if n := identities(t, h, aliceID); n != 1 {
		t.Fatalf("alice has %d identities", n)
	}
	if st, _, uid := alice.Me(); st != http.StatusOK || uid != aliceID {
		t.Fatalf("alice's session changed: %d %s", st, uid)
	}
	if evs, _ := h.Core.DB.AuditEvents(t.Context(), audit.IdentityLinkFailed); len(evs) != 1 ||
		evs[0].Reason != "identity_taken.gh" || evs[0].ActorID != aliceID {
		t.Fatalf("audit %+v", evs)
	}
}

const existsText = "already belongs to a Lem account that signs in another way"

// A new identity whose provider-verified email is another identity's, at providers trusted for
// email, creates nothing and is told to connect from Settings.
func TestSignUpWithAKnownVerifiedEmail(t *testing.T) {
	t.Run("refused, nothing created", func(t *testing.T) {
		h := cptest.New(t)
		h.NewBrowser().Login("idp", cptest.Alice.Subject)
		b := h.NewBrowser()
		resp := b.Callback(b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login))
		if resp.Status != http.StatusConflict || !strings.Contains(string(resp.Body), existsText) ||
			strings.Contains(string(resp.Body), "IdP") || b.Jar[auth.SessionCookie] != "" {
			t.Fatalf("%d %s", resp.Status, resp.Body)
		}
		if n := count(t, h, `SELECT count(*) FROM users`); n != 1 {
			t.Fatalf("%d users", n)
		}
		if got := owner(t, h, h.GitHub.URL(), aliceGHSub); got != "" {
			t.Fatalf("an identity was recorded for %s", got)
		}
		if evs, _ := h.Core.DB.AuditEvents(t.Context(), audit.SignInFailed); len(evs) != 1 || evs[0].Reason != "account_exists" {
			t.Fatalf("audit %+v", evs)
		}
		noEmailInAudit(t, h)
	})
	t.Run("under allowlist sign-up, an email entry is not bound", func(t *testing.T) {
		h := cptest.New(t, cptest.WithAllowlist)
		h.MustAdmin("allow", "idp", h.IdP.Issuer(), cptest.Alice.Subject)
		h.MustAdmin("allow", "gh", cptest.Alice.Email)
		h.NewBrowser().Login("idp", cptest.Alice.Subject)
		b := h.NewBrowser()
		if resp := b.Callback(b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login)); resp.Status != http.StatusConflict {
			t.Fatalf("%d %s", resp.Status, resp.Body)
		}
		if n := count(t, h, `SELECT count(*) FROM allowlist WHERE subject IS NOT NULL AND email IS NOT NULL`); n != 0 {
			t.Fatalf("%d email entries bound", n)
		}
	})
	// Only a primary address GitHub verified counts, never another of its addresses.
	t.Run("an unverified or non-primary GitHub address matches nothing", func(t *testing.T) {
		h := cptest.New(t)
		h.NewBrowser().Login("idp", cptest.Alice.Subject)
		h.GitHub.AddUser(oidctest.GitHubUser{ID: 61, Login: "unverified", Emails: []oidctest.GitHubEmail{
			{Email: cptest.Alice.Email, Primary: true}, {Email: "x@other.test", Verified: true}}})
		h.GitHub.AddUser(oidctest.GitHubUser{ID: 62, Login: "secondary", Emails: []oidctest.GitHubEmail{
			{Email: cptest.Alice.Email, Verified: true}, {Email: "y@other.test", Primary: true, Verified: true}}})
		h.NewBrowser().Login("gh", "unverified")
		h.NewBrowser().Login("gh", "secondary")
		if n := count(t, h, `SELECT count(*) FROM users`); n != 3 {
			t.Fatalf("%d users", n)
		}
	})
	t.Run("an address the existing account has unverified matches nothing", func(t *testing.T) {
		h := cptest.New(t)
		h.IdP.AddUser(oidctest.User{Subject: "alice-unverified", Email: cptest.Alice.Email, Name: "Alice"})
		h.NewBrowser().Login("idp", "alice-unverified")
		h.NewBrowser().Login("gh", cptest.AliceGH.Login)
		if n := count(t, h, `SELECT count(*) FROM users`); n != 2 {
			t.Fatalf("%d users", n)
		}
	})
	t.Run("a provider not trusted for email neither matches nor is matched", func(t *testing.T) {
		h := cptest.New(t)
		h.NewBrowser().Login("other", cptest.Alice.Subject)
		h.NewBrowser().Login("gh", cptest.AliceGH.Login)
		h.NewBrowser().Login("other", cptest.Bob.Subject)
		if n := count(t, h, `SELECT count(*) FROM users`); n != 3 {
			t.Fatalf("%d users", n)
		}
	})
}

func TestLinkedIdentityNeedsNoAllowlistEntry(t *testing.T) {
	h := cptest.New(t, cptest.WithAllowlist)
	h.MustAdmin("allow", "idp", h.IdP.Issuer(), cptest.Alice.Subject)
	_, alice := linkedAlice(t, h)
	gh := h.NewBrowser()
	gh.Login("gh", cptest.AliceGH.Login)
	if _, _, uid := gh.Me(); uid != alice {
		t.Fatalf("GitHub signs in to %s, want %s", uid, alice)
	}
	// Disallowing the account disables it for every identity.
	h.MustAdmin("disallow", "idp", h.IdP.Issuer(), cptest.Alice.Subject)
	b := h.NewBrowser()
	if resp := b.Callback(b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login)); resp.Status != http.StatusForbidden {
		t.Fatalf("a disabled user's linked identity: %d %s", resp.Status, resp.Body)
	}
}

func disconnect(b *cptest.Browser, provider string) *cptest.Response {
	return b.Do(http.MethodPost, "/v1/identities/"+provider+"/disconnect", nil)
}

func TestDisconnectAProvider(t *testing.T) {
	h := cptest.New(t)
	idp, alice := linkedAlice(t, h)
	gh := h.NewBrowser()
	gh.Login("gh", cptest.AliceGH.Login)

	if resp := h.NewBrowser().Do(http.MethodPost, "/v1/identities/gh/disconnect", nil); resp.Status != http.StatusUnauthorized {
		t.Fatalf("without a session: %d %s", resp.Status, resp.Body)
	}
	if resp := idp.DoHeader(http.MethodPost, "/v1/identities/gh/disconnect", nil,
		http.Header{"Origin": {"https://evil.test"}, "Sec-Fetch-Site": {"cross-site"}}); resp.Status != http.StatusForbidden {
		t.Fatalf("cross-site: %d %s", resp.Status, resp.Body)
	}
	if resp := disconnect(idp, "nope"); resp.Status != http.StatusNotFound {
		t.Fatalf("an unknown provider: %d %s", resp.Status, resp.Body)
	}
	if resp := disconnect(idp, "other"); resp.Status != http.StatusNotFound {
		t.Fatalf("a provider not connected: %d %s", resp.Status, resp.Body)
	}
	if resp := disconnect(idp, "gh"); resp.Status != http.StatusNoContent {
		t.Fatalf("disconnect: %d %s", resp.Status, resp.Body)
	}
	if st, _, _ := gh.Me(); st != http.StatusUnauthorized {
		t.Fatalf("the GitHub session is still live: %d", st)
	}
	if st, _, uid := idp.Me(); st != http.StatusOK || uid != alice {
		t.Fatalf("the session of the identity kept ended: %d", st)
	}
	if got := owner(t, h, h.GitHub.URL(), aliceGHSub); got != "" {
		t.Fatalf("still connected to %s", got)
	}
	if got := connected(t, idp); !slices.Equal(got, []string{"idp"}) {
		t.Fatalf("connected %v", got)
	}
	if resp := disconnect(idp, "idp"); resp.Status != http.StatusConflict {
		t.Fatalf("the last identity: %d %s", resp.Status, resp.Body)
	}
	if n := identities(t, h, alice); n != 1 {
		t.Fatalf("%d identities left", n)
	}
	if evs, _ := h.Core.DB.AuditEvents(t.Context(), audit.IdentityUnlinked); len(evs) != 1 || evs[0].ActorID != alice ||
		evs[0].Reason != "gh" {
		t.Fatalf("unlink audit %+v", evs)
	}
	noEmailInAudit(t, h)
}

// Disconnecting the identity the account was created with moves the account to the one left,
// ends this browser's session, and the account still signs in with the other.
func TestDisconnectTheFirstIdentity(t *testing.T) {
	h := cptest.New(t)
	idp, alice := linkedAlice(t, h)
	if resp := disconnect(idp, "idp"); resp.Status != http.StatusNoContent {
		t.Fatalf("disconnect: %d %s", resp.Status, resp.Body)
	}
	if st, _, _ := idp.Me(); st != http.StatusUnauthorized {
		t.Fatalf("the session of the disconnected identity is live: %d", st)
	}
	u, err := h.Core.DB.UserByID(t.Context(), alice)
	if err != nil {
		t.Fatal(err)
	}
	if u.Issuer != h.GitHub.URL() || u.Subject != aliceGHSub {
		t.Fatalf("the account names %s %s", u.Issuer, u.Subject)
	}
	gh := h.NewBrowser()
	gh.Login("gh", cptest.AliceGH.Login)
	if _, _, uid := gh.Me(); uid != alice {
		t.Fatalf("GitHub signs in to %s, want %s", uid, alice)
	}
}

// Connecting and disconnecting change how the account can be signed in to, so a stolen session
// cookie alone must not do either: both ask for a fresh re-authentication.
func TestConnectAndDisconnectNeedAStepUp(t *testing.T) {
	h := cptest.New(t)
	b, alice := linkedAlice(t, h)
	h.Clock.Advance(auth.StepUpMaxAge + 1)
	resp := b.DoHeader(http.MethodGet, "/auth/link?issuer=other&return_to=/settings", nil,
		http.Header{"Sec-Fetch-Site": {"same-origin"}})
	if resp.Status == http.StatusFound && strings.HasPrefix(resp.Location, h.Other.Issuer()) {
		t.Fatalf("a stale session started a link: %s", resp.Location)
	}
	if want := auth.StepUpURL("/settings/account"); resp.Status != http.StatusFound || resp.Location != want {
		t.Fatalf("a stale session's link: %d %q, want %q", resp.Status, resp.Location, want)
	}
	if n := count(t, h, `SELECT count(*) FROM login_attempts WHERE link_sid IS NOT NULL`); n != 0 {
		t.Fatalf("%d link attempts recorded", n)
	}
	if r := disconnect(b, "gh"); r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" {
		t.Fatalf("a stale session disconnected: %d %s", r.Status, r.Body)
	}
	if n := identities(t, h, alice); n != 2 {
		t.Fatalf("%d identities after a refused disconnect", n)
	}
	b.StepUp(cptest.Alice.Subject)
	if r := b.Callback(b.Authorize(startLink(t, b, "other"), cptest.Alice.Subject)); r.Status != http.StatusFound {
		t.Fatalf("link after a step-up: %d %s", r.Status, r.Body)
	}
	if r := disconnect(b, "gh"); r.Status != http.StatusNoContent {
		t.Fatalf("disconnect after a step-up: %d %s", r.Status, r.Body)
	}
	if n := identities(t, h, alice); n != 2 {
		t.Fatalf("%d identities, want idp and other", n)
	}
}

// A step-up is vouched for only by an identity the user had when it began: one attached since
// (here written straight into the store) is refused. Connecting needs a step-up of its own, so a
// thief holding only the cookie cannot get there through the API.
func TestStepUpNotByAnIdentityConnectedSince(t *testing.T) {
	h := cptest.New(t)
	_, alice := linkedAlice(t, h)
	gh := h.NewBrowser()
	gh.Login("gh", cptest.AliceGH.Login)
	h.Clock.Advance(auth.StepUpMaxAge + 1)
	cb := gh.Authorize(gh.StartStepUp(), cptest.BobGH.Login)
	h.Clock.Advance(2 * time.Second)
	db := h.Core.DB.SQL()
	if _, err := db.Exec(`DELETE FROM user_identities WHERE user_id = ? AND issuer = ?`, alice, h.GitHub.URL()); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES (?, ?, ?, ?)`,
		h.GitHub.URL(), strconv.FormatInt(cptest.BobGH.ID, 10), alice, h.Clock.Now().Unix()); err != nil {
		t.Fatal(err)
	}
	if resp := gh.Callback(cb); resp.Status != http.StatusBadRequest {
		t.Fatalf("a step-up vouched for by an identity connected since: %d %s", resp.Status, resp.Body)
	}
	if h.Core.Auth.StepUpFresh(gh.Principal().Session) {
		t.Fatal("the session is fresh")
	}
}

// A session whose provider has left the configuration steps up at another of the user's.
func TestStepUpWhenTheSessionsProviderIsGone(t *testing.T) {
	h := cptest.New(t)
	linkedAlice(t, h)
	gh := h.NewBrowser()
	gh.Login("gh", cptest.AliceGH.Login)
	h.Core.Config.Issuers = slices.DeleteFunc(slices.Clone(h.Core.Config.Issuers),
		func(i config.Issuer) bool { return i.Slug == "gh" })
	h.Clock.Advance(auth.StepUpMaxAge + 1)
	loc := gh.StartStepUp()
	if !strings.HasPrefix(loc, h.IdP.Issuer()) {
		t.Fatalf("step-up goes to %s", loc)
	}
	if resp := gh.Callback(gh.Authorize(loc, cptest.Alice.Subject)); resp.Status != http.StatusFound {
		t.Fatalf("step-up: %d %s", resp.Status, resp.Body)
	}
	if !h.Core.Auth.StepUpFresh(gh.Principal().Session) {
		t.Fatal("the session is not fresh")
	}
}

// Under allowlist sign-up an account keeps an identity with an allowlist entry: disconnecting the
// one the entry names, when no other has one, would lock the account out.
func TestDisconnectUnderAllowlist(t *testing.T) {
	h := cptest.New(t, cptest.WithAllowlist)
	h.MustAdmin("allow", "idp", h.IdP.Issuer(), cptest.Alice.Subject)
	idp, alice := linkedAlice(t, h)
	if r := disconnect(idp, "idp"); r.Status != http.StatusConflict || r.Error() != "conflict" {
		t.Fatalf("disconnecting the only identity with an entry: %d %s", r.Status, r.Body)
	}
	if n := identities(t, h, alice); n != 2 {
		t.Fatalf("%d identities", n)
	}
	if st, _, _ := idp.Me(); st != http.StatusOK {
		t.Fatalf("a refused disconnect ended the session: %d", st)
	}
	if r := disconnect(idp, "gh"); r.Status != http.StatusNoContent {
		t.Fatalf("disconnecting the one without: %d %s", r.Status, r.Body)
	}
	_, alice2 := linkedAlice2(t, h, idp)
	h.MustAdmin("allow", "gh", h.GitHub.URL(), aliceGHSub)
	if r := disconnect(idp, "idp"); r.Status != http.StatusNoContent || alice2 != alice {
		t.Fatalf("with an entry left elsewhere: %d %s", r.Status, r.Body)
	}
}

func linkedAlice2(t *testing.T, h *cptest.Harness, b *cptest.Browser) (*cptest.Browser, string) {
	t.Helper()
	if resp := b.Callback(b.Authorize(startLink(t, b, "gh"), cptest.AliceGH.Login)); resp.Status != http.StatusFound {
		t.Fatalf("link: %d %s", resp.Status, resp.Body)
	}
	_, _, uid := b.Me()
	return b, uid
}

func TestConnectAProviderAlreadyConnected(t *testing.T) {
	t.Run("the start is refused", func(t *testing.T) {
		h := cptest.New(t)
		b, _ := linkedAlice(t, h)
		resp := b.DoHeader(http.MethodGet, "/auth/link?issuer=gh", nil, http.Header{"Sec-Fetch-Site": {"same-origin"}})
		if resp.Status != http.StatusConflict || resp.Error() != "conflict" {
			t.Fatalf("%d %s", resp.Status, resp.Body)
		}
	})
	t.Run("two attempts at once: the second is refused at its callback", func(t *testing.T) {
		h := cptest.New(t)
		h.GitHub.AddUser(oidctest.GitHubUser{ID: 515, Login: "alice-second",
			Emails: []oidctest.GitHubEmail{{Email: "alice@second.example.test", Primary: true, Verified: true}}})
		b := h.NewBrowser()
		b.Login("idp", cptest.Alice.Subject)
		_, _, alice := b.Me()
		first := b.Authorize(startLink(t, b, "gh"), cptest.AliceGH.Login)
		firstPre := b.Jar[auth.PreauthCookie]
		second := b.Authorize(startLink(t, b, "gh"), "alice-second")
		if resp := b.Callback(second); resp.Status != http.StatusFound {
			t.Fatalf("the second attempt: %d %s", resp.Status, resp.Body)
		}
		b.Jar[auth.PreauthCookie] = firstPre
		resp := b.Callback(first)
		if resp.Status != http.StatusConflict || !strings.Contains(string(resp.Body), "already has a GitHub account connected") {
			t.Fatalf("the first attempt after the second: %d %s", resp.Status, resp.Body)
		}
		if n := identities(t, h, alice); n != 2 || owner(t, h, h.GitHub.URL(), aliceGHSub) != "" {
			t.Fatalf("%d identities", n)
		}
		if evs, _ := h.Core.DB.AuditEvents(t.Context(), audit.IdentityLinkFailed); len(evs) != 1 || evs[0].Reason != "issuer_linked.gh" {
			t.Fatalf("audit %+v", evs)
		}
	})
}

// Two disconnects at once, of each of two identities, leave one: the count and the delete are
// one transaction.
func TestConcurrentDisconnectsKeepOne(t *testing.T) {
	for i := range 8 {
		h := cptest.New(t)
		b, alice := linkedAlice(t, h)
		var wg sync.WaitGroup
		codes := make([]int, 2)
		for j, p := range []string{"idp", "gh"} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				codes[j] = disconnect(b, p).Status
			}()
		}
		wg.Wait()
		if n := identities(t, h, alice); n != 1 {
			t.Fatalf("round %d: %d identities left (answers %v)", i, n, codes)
		}
		if ok := slices.Index(codes, http.StatusNoContent); ok < 0 || slices.Index(codes[ok+1:], http.StatusNoContent) >= 0 {
			t.Fatalf("round %d: answers %v", i, codes)
		}
	}
}
