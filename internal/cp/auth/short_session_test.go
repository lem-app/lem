// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func sessionCookie(t *testing.T, resp *cptest.Response) *http.Cookie {
	t.Helper()
	var found *http.Cookie
	for _, c := range (&http.Response{Header: resp.Header}).Cookies() {
		if c.Name == auth.SessionCookie {
			if found != nil {
				t.Fatalf("two session cookies: %v", resp.Header.Values("Set-Cookie"))
			}
			found = c
		}
	}
	if found == nil {
		t.Fatalf("no session cookie: %d %s", resp.Status, resp.Body)
	}
	return found
}

// Dropped when the browser closes, and otherwise as strict as any session's.
func closesWithBrowser(t *testing.T, c *http.Cookie) {
	t.Helper()
	if c.MaxAge != 0 || !c.Expires.IsZero() {
		t.Errorf("the short session's cookie outlives the browser: %s", c.Raw)
	}
	if !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Domain != "" {
		t.Errorf("the short session's cookie: %s", c.Raw)
	}
}

// As stored, read without a request that could count as use.
func stored(t *testing.T, h *cptest.Harness, sid string) store.Session {
	t.Helper()
	s, err := h.Core.DB.LiveSessionBySID(t.Context(), sid, h.Clock.Now())
	if err != nil {
		t.Fatalf("session: %v", err)
	}
	return s
}

func ends(t *testing.T, s store.Session, idle, absolute time.Time) {
	t.Helper()
	if s.IdleExpiresAt.Unix() != idle.Unix() || s.AbsoluteExpireAt.Unix() != absolute.Unix() {
		t.Errorf("the session ends at %s unused and %s at most, want %s and %s",
			s.IdleExpiresAt, s.AbsoluteExpireAt, idle.UTC(), absolute.UTC())
	}
}

func post(t *testing.T, b *cptest.Browser, path string) *cptest.Response {
	t.Helper()
	r := b.Do(http.MethodPost, path, nil)
	if r.Status != http.StatusNoContent {
		t.Fatalf("%s: %d %s", path, r.Status, r.Body)
	}
	return r
}

func signedOut(t *testing.T, what string, b *cptest.Browser) {
	t.Helper()
	if st, _, _ := b.Me(); st != http.StatusUnauthorized {
		t.Errorf("%s: %d, want %d", what, st, http.StatusUnauthorized)
	}
}

func signedIn(t *testing.T, what string, b *cptest.Browser) {
	t.Helper()
	if st, _, _ := b.Me(); st != http.StatusOK {
		t.Fatalf("%s: %d, want %d", what, st, http.StatusOK)
	}
}

func TestShortSignIn(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b := h.NewBrowser()
	resp := b.Callback(b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject))
	closesWithBrowser(t, sessionCookie(t, resp))
	end := h.Clock.Now().Add(config.DefaultShortSessionAbsolute)
	ends(t, b.Principal().Session, end, end)
}

func TestLongSignIn(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	resp := b.Callback(b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject))
	if c := sessionCookie(t, resp); c.MaxAge != int(config.DefaultSessionAbsolute/time.Second) {
		t.Errorf("the long session's cookie: %s", c.Raw)
	}
	now := h.Clock.Now()
	ends(t, b.Principal().Session, now.Add(config.DefaultSessionIdle), now.Add(config.DefaultSessionAbsolute))
}

func TestShorterConfiguredLimitsWin(t *testing.T) {
	const idle, absolute = config.DefaultShortSessionAbsolute / 4, config.DefaultShortSessionAbsolute / 2
	h := cptest.New(t, cptest.WithShortSignIns, func(s *cptest.Setup) { s.Config.SessionIdle, s.Config.SessionAbsolute = idle, absolute })
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	start := h.Clock.Now()
	ends(t, b.Principal().Session, start.Add(idle), start.Add(absolute))
	post(t, b, "/v1/session/untrust")
	ends(t, b.Principal().Session, start.Add(idle), start.Add(absolute))
}

// The cookie is kept past the limit, as a browser that restores its tabs keeps it, and the page
// asks all along.
func TestShortSessionEndsInUse(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	end := h.Clock.Now().Add(config.DefaultShortSessionAbsolute)
	const step = config.DefaultShortSessionAbsolute / 24
	for h.Clock.Now().Add(step).Before(end) {
		h.Clock.Advance(step)
		signedIn(t, "in use before the limit", b)
		ends(t, b.Principal().Session, end, end)
	}
	h.Clock.Advance(step - time.Second)
	signedIn(t, "a second short of the limit", b)
	h.Clock.Advance(time.Second)
	signedOut(t, "at the limit", b)
}

func TestUntrust(t *testing.T) {
	h := cptest.New(t)
	b, other := h.NewBrowser(), h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	other.Login("idp", cptest.Alice.Subject)
	h.Clock.Advance(24 * time.Hour)
	signedIn(t, "precondition", b)
	value, sid := b.Jar[auth.SessionCookie], b.Principal().Session.SID

	c := sessionCookie(t, post(t, b, "/v1/session/untrust"))
	closesWithBrowser(t, c)
	if c.Value != value {
		t.Error("the cookie's value changed: requests under way would be refused")
	}
	end := h.Clock.Now().Add(config.DefaultShortSessionAbsolute)
	s := b.Principal().Session
	if !s.Short || s.SID != sid {
		t.Fatalf("the session after it: %+v", s)
	}
	ends(t, s, end, end)
	if o := other.Principal().Session; o.Short {
		t.Error("another browser's session is short now")
	}
	evs, err := h.Core.DB.AuditEvents(t.Context(), audit.SessionUntrusted)
	if err != nil || len(evs) != 1 || evs[0].SessionSID != sid || evs[0].ActorID != s.UserID {
		t.Errorf("audit %+v %v", evs, err)
	}
	h.Clock.Advance(config.DefaultShortSessionAbsolute)
	signedOut(t, "at its end", b)
	signedIn(t, "the other browser", other)
}

func TestUntrustNeverLengthens(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	end := h.Clock.Now().Add(config.DefaultShortSessionAbsolute)
	h.Clock.Advance(config.DefaultShortSessionAbsolute / 2)
	post(t, b, "/v1/session/untrust")
	ends(t, b.Principal().Session, end, end)
}

func TestUntrustIsRecordedOncePerAnswer(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	recorded := func(what string, want int) {
		t.Helper()
		for range 5 {
			closesWithBrowser(t, sessionCookie(t, post(t, b, "/v1/session/untrust")))
		}
		evs, err := h.Core.DB.AuditEvents(t.Context(), audit.SessionUntrusted)
		if err != nil || len(evs) != want {
			t.Fatalf("%s: %d rows %v, want %d", what, len(evs), err, want)
		}
	}
	recorded("a long session", 1)
	b.StepUp(cptest.Alice.Subject)
	recorded("a short session after a step-up", 2)
}

func TestTrust(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b, copied := h.NewBrowser(), h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	h.Clock.Advance(time.Minute)
	b.StepUp(cptest.Alice.Subject)
	copied.Jar[auth.SessionCookie] = b.Jar[auth.SessionCookie]
	stepUp := h.Clock.Now()
	sid := b.Principal().Session.SID
	const late = config.TrustWindow - time.Second
	h.Clock.Advance(late)
	c := sessionCookie(t, post(t, b, "/v1/session/trust"))
	if want := int((config.DefaultSessionAbsolute - late) / time.Second); c.MaxAge != want || !c.Secure || !c.HttpOnly {
		t.Errorf("a trusted browser's cookie, want it to last %d s: %s", want, c.Raw)
	}
	s := b.Principal().Session
	if s.Short || s.SID != sid {
		t.Fatalf("the trusted session: %+v", s)
	}
	end := stepUp.Add(config.DefaultSessionAbsolute)
	ends(t, s, h.Clock.Now().Add(config.DefaultSessionIdle), end)
	signedOut(t, "a copy of the cookie from before the trust", copied)
	evs, err := h.Core.DB.AuditEvents(t.Context(), audit.SessionTrusted)
	if err != nil || len(evs) != 1 || evs[0].SessionSID != sid || evs[0].ActorID != s.UserID {
		t.Errorf("audit %+v %v", evs, err)
	}

	h.Clock.Advance(24 * time.Hour)
	b.StepUp(cptest.Alice.Subject)
	refusesTrust(t, "a long session after a step-up", h, b, b.Principal().Session)
}

func refusesTrust(t *testing.T, what string, h *cptest.Harness, b *cptest.Browser, was store.Session) {
	t.Helper()
	cookie := b.Jar[auth.SessionCookie]
	r := b.Do(http.MethodPost, "/v1/session/trust", nil)
	if r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" || r.Header.Get("Set-Cookie") != "" {
		t.Errorf("%s: %d %s %q", what, r.Status, r.Body, r.Header.Get("Set-Cookie"))
	}
	if s := stored(t, h, was.SID); s.Short != was.Short || !s.AbsoluteExpireAt.Equal(was.AbsoluteExpireAt) {
		t.Fatalf("%s: the session is now %+v", what, s)
	}
	b.Jar[auth.SessionCookie] = cookie
	signedIn(t, what+": the session it was refused in", b)
}

// The next person at the browser, straight after its owner signed in and left the question open.
func TestTrustNeedsAStepUp(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	refusesTrust(t, "straight after the sign-in", h, b, b.Principal().Session)
	b.StepUp(cptest.Alice.Subject)
	h.Clock.Advance(config.TrustWindow)
	refusesTrust(t, "ten minutes after a step-up", h, b, b.Principal().Session)
	b.StepUp(cptest.Alice.Subject)
	post(t, b, "/v1/session/trust")
}

// It would sign the owner out and leave the copy signed in.
func TestTrustFromACopyOfALongSessionsCookie(t *testing.T) {
	h := cptest.New(t)
	b, copied := h.NewBrowser(), h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	copied.Jar[auth.SessionCookie] = b.Jar[auth.SessionCookie]
	refusesTrust(t, "the copy", h, copied, b.Principal().Session)
	signedIn(t, "the owner's browser", b)
}

// Someone at a browser that was never trusted, after the person left it without an answer.
func TestTrustAfterTheWindow(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	b.StepUp(cptest.Alice.Subject)
	was := b.Principal().Session
	h.Clock.Advance(config.TrustWindow)
	refusesTrust(t, "at the end of the window", h, b, was)
	h.Clock.Advance(3 * time.Hour)
	refusesTrust(t, "hours later", h, b, was)
}

// The next person at the browser, within the window.
func TestTrustAfterAnAnswer(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	b.StepUp(cptest.Alice.Subject)
	was := b.Principal().Session
	post(t, b, "/v1/session/untrust")
	refusesTrust(t, "straight after Not now", h, b, was)
	h.Clock.Advance(time.Minute)
	refusesTrust(t, "a minute after Not now", h, b, was)

	b.StepUp(cptest.Alice.Subject)
	ends(t, stored(t, h, was.SID), was.IdleExpiresAt, was.AbsoluteExpireAt)
	post(t, b, "/v1/session/trust")
	refusesTrust(t, "a second yes to one step-up", h, b, b.Principal().Session)
	post(t, b, "/v1/session/untrust")
	refusesTrust(t, "after Stop trusting", h, b, b.Principal().Session)
}

// The clock stepped back after the step-up: the window must not grow by the error.
func TestTrustWithAStepUpInTheFuture(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	b.StepUp(cptest.Alice.Subject)
	was := b.Principal().Session
	h.Clock.Advance(-time.Hour)
	refusesTrust(t, "a step-up an hour from now", h, b, was)
}

// A deployment that asks for a more recent sign-in asks for it here too.
func TestTrustKeepsAShorterReauthWindow(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns, func(s *cptest.Setup) { s.Config.ReauthWindow = config.MinReauthWindow })
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	was := b.Principal().Session
	b.StepUp(cptest.Alice.Subject)
	h.Clock.Advance(config.MinReauthWindow)
	refusesTrust(t, "after a step-up", h, b, was)
}

// Every other request that writes a session or its cookie.
func TestNothingElseLengthensAShortSession(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	was := b.Principal().Session
	unchanged := func(what string) {
		t.Helper()
		s := stored(t, h, was.SID)
		if !s.Short {
			t.Fatalf("%s: the session is no longer short", what)
		}
		ends(t, s, was.IdleExpiresAt, was.AbsoluteExpireAt)
	}
	h.Clock.Advance(2 * time.Minute)
	for _, rt := range []struct {
		method, path string
		body         any
	}{
		{http.MethodPost, "/v1/session/trust", map[string]int{"days": 365}},
		{http.MethodGet, "/v1/session/trust", nil},
		{http.MethodDelete, "/v1/session/untrust", nil},
		{http.MethodPost, "/v1/session/untrust", map[string]bool{"short": false}},
		{http.MethodPost, "/v1/session/untrust", nil},
	} {
		b.Do(rt.method, rt.path, rt.body)
		unchanged(rt.method + " " + rt.path)
	}

	resp := b.Callback(b.Authorize(b.StartStepUp(), cptest.Alice.Subject))
	if resp.Status != http.StatusFound {
		t.Fatalf("step-up: %d %s", resp.Status, resp.Body)
	}
	closesWithBrowser(t, sessionCookie(t, resp))
	unchanged("a step-up")

	link := b.DoHeader(http.MethodGet, "/auth/link?issuer=gh&return_to=/settings", nil, http.Header{"Sec-Fetch-Site": {"same-origin"}})
	linked := b.Callback(b.Authorize(link.Location, cptest.AliceGH.Login))
	if linked.Status != http.StatusFound || strings.Contains(strings.Join(linked.Header.Values("Set-Cookie"), "\n"), auth.SessionCookie+"=") {
		t.Fatalf("connecting a provider: %d %v", linked.Status, linked.Header.Values("Set-Cookie"))
	}
	unchanged("connecting a provider")
}

// The answer was changed in another tab while the step-up was at the provider.
func TestUntrustedDuringAStepUp(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	cb := b.Authorize(b.StartStepUp(), cptest.Alice.Subject)
	post(t, b, "/v1/session/untrust")
	closesWithBrowser(t, sessionCookie(t, b.Callback(cb)))
	if !b.Principal().Session.Short {
		t.Fatal("the step-up made the session long")
	}
}

// The answer lands after the callback has read the session and before it writes it: the callback
// records the use of a session a minute old between the two.
func TestUntrustedBetweenAStepUpsReadAndWrite(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	cb := b.Authorize(b.StartStepUp(), cptest.Alice.Subject)
	h.Clock.Advance(time.Minute)
	if _, err := h.Core.DB.SQL().Exec(`CREATE TRIGGER untrusted_meanwhile AFTER UPDATE OF last_seen_at ON sessions
		BEGIN UPDATE sessions SET short = 1, trust_until = NULL WHERE sid = NEW.sid; END`); err != nil {
		t.Fatal(err)
	}
	resp := b.Callback(cb)
	if resp.Status != http.StatusFound {
		t.Fatalf("step-up: %d %s", resp.Status, resp.Body)
	}
	closesWithBrowser(t, sessionCookie(t, resp))
	if !b.Principal().Session.Short {
		t.Fatal("the step-up made the session long")
	}
}

// Each needs a recent sign-in, and says whether it was refused for want of one.
var needRecentSignIn = map[string]func(*testing.T, *cptest.Browser) bool{
	"connecting a provider": func(t *testing.T, b *cptest.Browser) bool {
		return startLink(t, b, "other") == auth.StepUpURL("/settings/account")
	},
	"disconnecting a provider": func(t *testing.T, b *cptest.Browser) bool {
		return reauthRequired(t, disconnect(b, "gh"))
	},
	"signing out others": func(t *testing.T, b *cptest.Browser) bool {
		return reauthRequired(t, b.Do(http.MethodPost, "/auth/logout-others", nil))
	},
	"adding a machine": func(t *testing.T, b *cptest.Browser) bool {
		_, _, resp := b.OpenLine()
		return reauthRequired(t, resp)
	},
}

func reauthRequired(t *testing.T, resp *cptest.Response) bool {
	t.Helper()
	if resp.Status == http.StatusUnauthorized && resp.Error() == "reauth_required" {
		return true
	}
	if resp.Status != http.StatusNoContent {
		t.Fatalf("%d %s", resp.Status, resp.Body)
	}
	return false
}

func withTwoProviders(t *testing.T) (*cptest.Harness, *cptest.Browser) {
	t.Helper()
	h := cptest.New(t, cptest.WithShortSignIns)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	h.Clock.Advance(time.Second)
	b.StepUp(cptest.Alice.Subject)
	if resp := b.Callback(b.Authorize(startLink(t, b, "gh"), cptest.AliceGH.Login)); resp.Status != http.StatusFound {
		t.Fatalf("connecting the second provider: %d %s", resp.Status, resp.Body)
	}
	b.Login("idp", cptest.Alice.Subject)
	h.Clock.Advance(time.Second)
	return h, b
}

// The next person at the browser, minutes after its owner signed in and left.
func TestUntrustedBrowserNeedsAStepUp(t *testing.T) {
	for state, answers := range map[string][]string{
		"no answer":            nil,
		"after Not now":        {"untrust"},
		"after Stop trusting":  {"step-up", "trust", "untrust"},
		"Not now to a step-up": {"step-up", "untrust"},
	} {
		for action, needsStepUp := range needRecentSignIn {
			t.Run(state+"/"+action, func(t *testing.T) {
				h, b := withTwoProviders(t)
				for _, a := range answers {
					if a == "step-up" {
						b.StepUp(cptest.Alice.Subject)
						continue
					}
					post(t, b, "/v1/session/"+a)
				}
				if !needsStepUp(t, b) {
					t.Error("accepted without a step-up")
				}
				h.Clock.Advance(time.Second)
				b.StepUp(cptest.Alice.Subject)
				if needsStepUp(t, b) {
					t.Error("refused after a step-up")
				}
			})
		}
	}
	for action, needsStepUp := range needRecentSignIn {
		t.Run("trusted/"+action, func(t *testing.T) {
			_, b := withTwoProviders(t)
			b.StepUp(cptest.Alice.Subject)
			post(t, b, "/v1/session/trust")
			if needsStepUp(t, b) {
				t.Error("refused in a browser just trusted")
			}
		})
	}
}

func TestPageIsToldThatAnUntrustedBrowserNeedsAStepUp(t *testing.T) {
	h, b := withTwoProviders(t)
	told := func(what string, want bool) {
		t.Helper()
		if got := cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response").StepUpFresh; got != want {
			t.Errorf("%s: step_up_fresh %v, want %v", what, got, want)
		}
	}
	told("before an answer", false)
	post(t, b, "/v1/session/untrust")
	told("after Not now", false)
	h.Clock.Advance(time.Second)
	b.StepUp(cptest.Alice.Subject)
	told("after a step-up", true)
	post(t, b, "/v1/session/trust")
	told("after Trust", true)
}

// The line was left on the screen, or copied from it, when the answer was given.
func TestInstallLineOpenedBeforeUntrust(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	tenant := b.Principal().Tenant.ID
	h.Clock.Advance(time.Second)
	b.StepUp(cptest.Alice.Subject)
	rid, secret, resp := b.OpenLine()
	if resp.Status != http.StatusNoContent {
		t.Fatalf("open: %d %s", resp.Status, resp.Body)
	}
	h.NewEngine("192.0.2.77").StartLine(rid, secret)
	post(t, b, "/v1/session/untrust")
	line := protocol.EncodeBase64URL(rid[:])
	if r := b.Claim(line, tenant); r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" {
		t.Fatalf("claim after Untrust: %d %s", r.Status, r.Body)
	}
	h.Clock.Advance(time.Second)
	b.StepUp(cptest.Alice.Subject)
	if r := b.Claim(line, tenant); r.Status != http.StatusOK {
		t.Fatalf("claim after a step-up: %d %s", r.Status, r.Body)
	}
}

// The line is opened at the end of the window, and the machine takes minutes to install.
func TestInstallLineOutlastsTheStepUp(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	tenant := b.Principal().Tenant.ID
	h.Clock.Advance(time.Second)
	b.StepUp(cptest.Alice.Subject)
	h.Clock.Advance(auth.StepUpMaxAge)
	rid, secret, resp := b.OpenLine()
	if resp.Status != http.StatusNoContent {
		t.Fatalf("open: %d %s", resp.Status, resp.Body)
	}
	h.Clock.Advance(5 * time.Minute)
	h.NewEngine("192.0.2.78").StartLine(rid, secret)
	if r := b.Claim(protocol.EncodeBase64URL(rid[:]), tenant); r.Status != http.StatusOK {
		t.Fatalf("claim: %d %s", r.Status, r.Body)
	}
}

// The provider's page was left open when the answer was given in another tab.
func TestUntrustedWhileConnectingAProvider(t *testing.T) {
	_, b := withTwoProviders(t)
	b.StepUp(cptest.Alice.Subject)
	cb := b.Authorize(startLink(t, b, "other"), cptest.Bob.Subject)
	post(t, b, "/v1/session/untrust")
	problem(t, b.Callback(cb), http.StatusBadRequest, "bad_request")
	if got := reasons(t, b.H, audit.IdentityLinkFailed); len(got) != 1 || got[0] != "session" {
		t.Errorf("audit %v", got)
	}
	if n := identities(t, b.H, b.Principal().User.ID); n != 2 {
		t.Errorf("%d sign-ins connected, want the 2 there were", n)
	}
}

func TestShortSessionSignsOut(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	b, own, kept := h.NewBrowser(), h.NewBrowser(), h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	kept.Jar[auth.SessionCookie] = b.Jar[auth.SessionCookie]
	post(t, b, "/auth/logout")
	signedOut(t, "its cookie after sign-out", kept)

	b.Login("idp", cptest.Alice.Subject)
	own.Login("idp", cptest.Alice.Subject)
	own.StepUp(cptest.Alice.Subject)
	post(t, own, "/v1/session/trust")
	post(t, own, "/auth/logout-others")
	signedOut(t, "after Sign out other browsers", b)
	signedIn(t, "the browser that asked", own)
}

func TestShortSessionIsReported(t *testing.T) {
	h := cptest.New(t)
	b, own := h.NewBrowser(), h.NewBrowser()
	own.Login("idp", cptest.Alice.Subject)
	b.Login("idp", cptest.Alice.Subject)
	post(t, b, "/v1/session/untrust")
	me := func(b *cptest.Browser) wire.MeResponse {
		return cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response")
	}
	got := me(b).ShortSession
	if got == nil || got.EndsAt != h.Clock.Now().Add(config.DefaultShortSessionAbsolute).UnixMilli() {
		t.Errorf("the short session's page is told %+v", got)
	}
	if got := me(own).ShortSession; got != nil {
		t.Errorf("a long session's page is told %+v", got)
	}
	list := cptest.Body[wire.SessionListResponse](t, own.Do(http.MethodGet, "/v1/sessions", nil), "session.list.response")
	if len(list.Sessions) != 2 {
		t.Fatalf("sessions %+v", list.Sessions)
	}
	for _, s := range list.Sessions {
		if s.Short == s.Current {
			t.Errorf("seen from her own browser: %+v", s)
		}
	}
}

func TestPageIsToldWhetherItCanTrust(t *testing.T) {
	h := cptest.New(t, cptest.WithShortSignIns)
	told := func(what string, b *cptest.Browser, want bool) {
		t.Helper()
		if got := cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response").CanTrust; got != want {
			t.Errorf("%s: can_trust %v, want %v", what, got, want)
		}
	}
	yes, no, late := h.NewBrowser(), h.NewBrowser(), h.NewBrowser()
	for _, b := range []*cptest.Browser{yes, no, late} {
		b.Login("idp", cptest.Alice.Subject)
		told("after a sign-in", b, false)
		b.StepUp(cptest.Alice.Subject)
		told("after a step-up", b, true)
	}
	post(t, yes, "/v1/session/trust")
	told("after Trust", yes, false)
	yes.StepUp(cptest.Alice.Subject)
	told("a long session after a step-up", yes, false)
	post(t, no, "/v1/session/untrust")
	told("after Not now", no, false)
	no.StepUp(cptest.Alice.Subject)
	told("a short session after a step-up", no, true)

	h.Clock.Advance(config.TrustWindow - time.Second)
	told("a second before the window ends", late, true)
	h.Clock.Advance(time.Second)
	told("at the end of the window", late, false)
	h.Clock.Advance(-time.Hour)
	told("with the step-up in the future", late, false)
}

// What copied browser files lack: only the live session is told it, and only once its person said that they
// trust the browser. A session from before they were asked is long, and never said so.
func TestScreenHalfIsToldOnlyWhereTrustWasGiven(t *testing.T) {
	half := func(b *cptest.Browser) string {
		t.Helper()
		r := b.Do(http.MethodGet, "/v1/me", nil)
		if r.Header.Get("Cache-Control") != "no-store" {
			t.Errorf("Cache-Control %q", r.Header.Get("Cache-Control"))
		}
		return cptest.Body[wire.MeResponse](t, r, "me.response").ScreenHalf
	}
	h := cptest.New(t, cptest.WithShortSignIns)
	b, other := h.NewBrowser(), h.NewBrowser()
	for _, b := range []*cptest.Browser{b, other} {
		b.Login("idp", cptest.Alice.Subject)
		b.StepUp(cptest.Alice.Subject)
		if got := half(b); got != "" {
			t.Errorf("before Trust: %q", got)
		}
	}
	post(t, b, "/v1/session/trust")
	h.Clock.Advance(config.TrustWindow - time.Second)
	post(t, other, "/v1/session/trust")
	h.Clock.Advance(24 * time.Hour)
	b.StepUp(cptest.Alice.Subject)
	if half(other) == "" {
		t.Error("trusted at the last moment, and told nothing")
	}
	got := half(b)
	if raw, err := protocol.DecodeBase64URL(got); err != nil || len(raw) != 32 || half(b) != got {
		t.Fatalf("a trusted browser is told %q, then %q", got, half(b))
	}
	if half(other) == got {
		t.Error("two sessions of one user are told the same half")
	}
	post(t, b, "/v1/session/untrust")
	if s := half(b); s != "" {
		t.Errorf("once the browser is not trusted: %q", s)
	}
	post(t, other, "/auth/logout")
	r := other.Do(http.MethodGet, "/v1/me", nil)
	if r.Status != http.StatusUnauthorized || strings.Contains(string(r.Body), "screen_half") {
		t.Errorf("after the sign-out: %d %s", r.Status, r.Body)
	}

	never := cptest.New(t).NewBrowser()
	never.Login("idp", cptest.Alice.Subject)
	if never.Principal().Session.Short {
		t.Fatal("the session is short")
	}
	never.StepUp(cptest.Alice.Subject)
	if s := half(never); s != "" {
		t.Errorf("a long session whose person was never asked: %q", s)
	}
}
