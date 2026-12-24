// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth_test

import (
	"bytes"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/oidctest"
)

func warnings(t *testing.T) *bytes.Buffer {
	t.Helper()
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelWarn})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return &logs
}

// An attempt of the sender's own, ended by a wrong state: each leaves nothing pending.
func wrongState(t *testing.T, h *cptest.Harness, ip string) *cptest.Response {
	t.Helper()
	b := h.NewBrowser()
	from := http.Header{"X-Real-Ip": {ip}, "Sec-Fetch-Site": {"none"}}
	if r := b.DoHeader(http.MethodGet, "/auth/login?issuer=gh", nil, from); r.Status != http.StatusFound {
		t.Fatalf("start from %s: %d %s", ip, r.Status, r.Body)
	}
	return b.DoHeader(http.MethodGet, "/auth/callback/gh?state=x&code=y", nil, from)
}

func withoutAnAttempt(h *cptest.Harness, ip string, cookies map[string]string) *cptest.Response {
	return h.Do(cptest.Request{Method: http.MethodGet, Path: "/auth/callback/gh", Cookies: cookies, Header: http.Header{"X-Real-Ip": {ip}}})
}

func TestSignInFailuresOfOneNetworkAreBounded(t *testing.T) {
	logs := warnings(t)
	h := cptest.New(t)
	h.IdP.Set(func(s *oidctest.Settings) { s.Mutate = func(_, c map[string]any) { c["nonce"] = "another" } })
	b := h.NewBrowser()
	refused(t, b, b.Callback(b.Authorize(b.StartLogin("idp", ""), cptest.Alice.Subject)))
	before := reasons(t, h, audit.SignInFailed)
	if len(before) != 1 {
		t.Fatalf("precondition: %v", before)
	}

	const n = 200
	first := wrongState(t, h, "198.51.100.1")
	for i := 1; i < n; i++ {
		r := wrongState(t, h, fmt.Sprintf("198.51.100.%d", i%250+1))
		if r.Status != http.StatusBadRequest || !bytes.Equal(r.Body, first.Body) {
			t.Fatalf("attempt %d is answered %d %s, the first %s", i, r.Status, r.Body, first.Body)
		}
	}
	withoutAnAttempt(h, "198.51.100.9", nil)
	withoutAnAttempt(h, "198.51.100.9", map[string]string{auth.PreauthCookie: "made-up"})
	got := reasons(t, h, audit.SignInFailed)
	if len(got) != 1+auth.FailuresPerNetPerHour {
		t.Fatalf("%d rows for %d failures from one network, want %d", len(got)-1, n+2, auth.FailuresPerNetPerHour)
	}
	if got[0] != before[0] {
		t.Fatalf("the row from before the flood is now %q, was %q", got[0], before[0])
	}
	if lines := strings.Count(logs.String(), "sign-in failures"); lines != 1 || strings.Contains(logs.String(), "198.51.100") {
		t.Fatalf("want one line that names no address:\n%s", logs)
	}

	wrongState(t, h, "203.0.113.1")
	if n := len(reasons(t, h, audit.SignInFailed)); n != len(got)+1 {
		t.Fatalf("another network's failure during the flood: %d rows, want %d", n, len(got)+1)
	}
	h.Clock.Advance(time.Hour)
	wrongState(t, h, "198.51.100.1")
	if n := len(reasons(t, h, audit.SignInFailed)); n != len(got)+2 {
		t.Fatalf("an hour later: %d rows, want %d", n, len(got)+2)
	}
}

func TestSignInFailuresOfManyNetworksAreBounded(t *testing.T) {
	logs := warnings(t)
	h := cptest.New(t)
	for i := range auth.FailuresPerHour + 100 {
		if r := withoutAnAttempt(h, fmt.Sprintf("10.%d.%d.1", i/250, i%250), nil); r.Status != http.StatusBadRequest {
			t.Fatalf("callback %d: %d %s", i, r.Status, r.Body)
		}
	}
	if n := len(reasons(t, h, audit.SignInFailed)); n != auth.FailuresPerHour {
		t.Fatalf("%d rows, want %d", n, auth.FailuresPerHour)
	}
	if lines := strings.Count(logs.String(), "sign-in failures"); lines != 1 {
		t.Fatalf("want one line:\n%s", logs)
	}
}

// Whoever has an address already in use here at one provider can come back as often as they like.
func TestAccountExistsRowsAreBounded(t *testing.T) {
	h := cptest.New(t)
	h.NewBrowser().Login("idp", cptest.Alice.Subject)
	for range auth.FailuresPerNetPerHour + 5 {
		b := h.NewBrowser()
		if r := b.Callback(b.Authorize(b.StartLogin("gh", ""), cptest.AliceGH.Login)); r.Status != http.StatusConflict {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
	}
	if n := len(reasons(t, h, audit.SignInFailed)); n != auth.FailuresPerNetPerHour {
		t.Fatalf("%d rows, want %d", n, auth.FailuresPerNetPerHour)
	}
}

// A signed-in session's failures name it, and a flood of the anonymous must not hide them.
func TestStepUpFailuresAreRecordedThroughAFlood(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	for range auth.FailuresPerNetPerHour + 5 {
		b.H.Do(cptest.Request{Method: http.MethodGet, Path: "/auth/callback/gh"})
	}
	b.Callback(b.Authorize(b.StartStepUp(), cptest.Bob.Subject))
	if got := reasons(t, h, audit.StepUpFailed); len(got) != 1 || got[0] != "identity_mismatch" {
		t.Fatalf("audit %v", got)
	}
}
