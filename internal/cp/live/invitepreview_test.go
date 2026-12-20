// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/oidctest"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// As the build writes it: the bundled icon under a hashed name.
const previewIndex = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="lem-origin-suffix" content="__LEM_ORIGIN_SUFFIX__" />
    <link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon-Ab12Cd34.png" />
    <title>Lem</title>
  </head>
  <body><div id="root"></div></body>
</html>
`

func withPreviewDashboard(t *testing.T) func(*cptest.Setup) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte(previewIndex), 0o644); err != nil {
		t.Fatal(err)
	}
	return func(s *cptest.Setup) { s.Config.DashboardDir = dir }
}

// What a message app's fetcher does: a GET from its own address, no cookies.
func preview(w *sworld, id, ip string) *cptest.Response {
	w.t.Helper()
	return w.h.Do(cptest.Request{Method: http.MethodGet, Path: "/i/" + id,
		Header: http.Header{"X-Real-IP": {ip}, "User-Agent": {"Slackbot-LinkExpanding 1.0"}}})
}

var (
	titleRE   = regexp.MustCompile(`<title>([^<]*)</title>`)
	ogTitleRE = regexp.MustCompile(`<meta property="og:title" content="([^"]*)" />`)
)

func previewTitle(t *testing.T, r *cptest.Response) string {
	t.Helper()
	if r.Status != http.StatusOK {
		t.Fatalf("preview: %d %s", r.Status, r.Body)
	}
	m, og := titleRE.FindAllSubmatch(r.Body, -1), ogTitleRE.FindAllSubmatch(r.Body, -1)
	if len(m) != 1 || len(og) != 1 || string(m[0][1]) != string(og[0][1]) {
		t.Fatalf("one <title> and one og:title, the same: %s", r.Body)
	}
	return string(m[0][1])
}

func TestInvitationPreviewNamesSharerAndThing(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, withPreviewDashboard(t))
	sv, tok := w.invite(trm, "terminal.viewer", "")
	r := preview(w, sv.ID, "198.51.100.20")
	if got := previewTitle(t, r); got != "Alice is sharing shell with you on Lem" {
		t.Fatalf("title %q", got)
	}
	body := string(r.Body)
	for _, want := range []string{
		`<meta property="og:site_name" content="Lem" />`,
		`<meta property="og:description" content="`,
		`<meta property="og:image" content="` + cptest.Origin + `/assets/apple-touch-icon-Ab12Cd34.png" />`,
		`<meta name="twitter:card" content="summary" />`,
		`<meta name="robots" content="noindex" />`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("no %q in %s", want, body)
		}
	}
	// Only what the sharer chose to send: no address, account, machine, expiry or secret.
	for _, never := range []string{cptest.Alice.Email, w.aliceID, w.m.ID, tok, "192.0.2.10", sv.ID,
		time.UnixMilli(sv.InviteExpiresAt).UTC().Format("2006")} {
		if strings.Contains(body, never) {
			t.Fatalf("the preview carries %q: %s", never, body)
		}
	}
	h := r.Header
	if h.Get("Cache-Control") != "no-store" || h.Get("Referrer-Policy") != "no-referrer" ||
		h.Get("X-Content-Type-Options") != "nosniff" || h.Get("Set-Cookie") != "" ||
		h.Get("X-Robots-Tag") != "noindex" {
		t.Fatalf("headers %v", h)
	}
	// The dashboard's own policy, not a looser one.
	dash := w.h.Do(cptest.Request{Method: http.MethodGet, Path: "/"})
	if csp := h.Get("Content-Security-Policy"); csp == "" || csp != dash.Header.Get("Content-Security-Policy") {
		t.Fatalf("csp %q, the dashboard's %q", csp, dash.Header.Get("Content-Security-Policy"))
	}
}

func TestInvitationPreviewChangesNothing(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, withPreviewDashboard(t))
	sv, tok := w.invite(trm, "terminal.viewer", "")
	ctx := context.Background()
	before, err := w.h.Core.DB.ShareByID(ctx, sv.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Fetchers come back, from several addresses, and HEAD as well as GET.
	for i, ip := range []string{"198.51.100.21", "198.51.100.21", "203.0.113.9", "2001:db8::7"} {
		previewTitle(t, preview(w, sv.ID, ip))
		if i == 0 {
			hr := w.h.Do(cptest.Request{Method: http.MethodHead, Path: "/i/" + sv.ID,
				Header: http.Header{"X-Real-IP": {ip}}})
			if hr.Status != http.StatusOK || len(hr.Body) != 0 || hr.Header.Get("Cache-Control") != "no-store" ||
				hr.Header.Get("Referrer-Policy") != "no-referrer" || hr.Header.Get("Set-Cookie") != "" {
				t.Fatalf("HEAD: %d %v %q", hr.Status, hr.Header, hr.Body)
			}
		}
	}
	after, err := w.h.Core.DB.ShareByID(ctx, sv.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("a preview changed the share:\n%+v\n%+v", before, after)
	}
	// Signed in, the invitee still finds and accepts it as the link's first use.
	if r := invitation(w.bob, "lookup", tok, ""); r.Status != http.StatusOK {
		t.Fatalf("lookup after previews: %d %s", r.Status, r.Body)
	}
	if s := w.accept(w.bob, tok); s.State != string(store.ShareAccepted) {
		t.Fatalf("accept after previews: %+v", s)
	}
}

// Ended, accepted, expired, unknown and malformed ids all get one page, byte for byte.
func TestInvitationPreviewGenericWhenNotLive(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, withPreviewDashboard(t))
	const ip = "198.51.100.30"
	unknown := preview(w, noShare, ip)
	if got := previewTitle(t, unknown); got != "Lem" {
		t.Fatalf("unknown: %q", got)
	}
	same := func(what string, r *cptest.Response) {
		t.Helper()
		if r.Status != unknown.Status || string(r.Body) != string(unknown.Body) {
			t.Fatalf("%s differs from an unknown id: %d %s", what, r.Status, r.Body)
		}
		for _, k := range []string{"Content-Type", "Cache-Control", "Referrer-Policy", "Content-Security-Policy",
			"Content-Length", "X-Robots-Tag"} {
			if r.Header.Get(k) != unknown.Header.Get(k) {
				t.Fatalf("%s: %s %q, unknown %q", what, k, r.Header.Get(k), unknown.Header.Get(k))
			}
		}
	}
	same("malformed", preview(w, "not-a-share", ip))
	same("lower case", preview(w, strings.ToLower(noShare), ip))

	ended, _ := w.invite(trm, "terminal.viewer", "")
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+ended.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	same("revoked", preview(w, ended.ID, ip))

	used, tok := w.invite(trm2, "terminal.viewer", "")
	w.accept(w.bob, tok)
	same("accepted", preview(w, used.ID, ip))

	expired, _ := w.invite(trm3, "terminal.viewer", "")
	if previewTitle(t, preview(w, expired.ID, ip)) == "Lem" {
		t.Fatal("a live invitation got the generic page")
	}
	w.h.Clock.Advance(time.UnixMilli(expired.InviteExpiresAt).Sub(w.h.Clock.Now()) + time.Second)
	same("expired", preview(w, expired.ID, ip))
}

func TestInvitationPreviewEscapesNames(t *testing.T) {
	parallel(t)
	nasty := "\"><script>alert('x')</script>\n<b x='y'>&amp;" + strings.Repeat("é", 80)
	w := appSetup(t, wire.VersionAppSharing, false, withPreviewDashboard(t))
	w.h.IdP.Set(func(s *oidctest.Settings) {
		s.Mutate = func(_, claims map[string]any) { claims["name"] = nasty }
	})
	w.alice.Login("idp", cptest.Alice.Subject)
	app := cptest.App(app1, 5173)
	app.Label = "Open \"Web\" UI <img src=x>"
	w.apps = []wire.InventoryItem{app, cptest.App(app2, 8080)}
	w.snap()
	sv, _ := w.invite(app1, "app.user", "")
	r := preview(w, sv.ID, "198.51.100.40")
	title := previewTitle(t, r)
	body := string(r.Body)
	for _, bad := range []string{"<script", "<b x", "<img", "'x'"} {
		if strings.Contains(body, bad) {
			t.Fatalf("%q unescaped in %s", bad, body)
		}
	}
	if strings.ContainsAny(title, "\r\n") {
		t.Fatalf("a newline from a name reached the page: %q", title)
	}
	want := "&#34;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&lt;b x=&#39;y&#39;&gt;&amp;amp;"
	if !strings.HasPrefix(title, want) || !strings.Contains(title, " is sharing Open &#34;Web&#34; UI &lt;img src=x&gt; with you on Lem") {
		t.Fatalf("title %q", title)
	}
	// Bounded: the name is cut at 64 bytes, never the sentence.
	if n := strings.Count(title, "é"); n != 10 {
		t.Fatalf("%d of the name's 80 é: %q", n, title)
	}
}

func TestInvitationPreviewNeverAnEmail(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, withPreviewDashboard(t))
	w.h.IdP.Set(func(s *oidctest.Settings) {
		s.Mutate = func(_, claims map[string]any) { claims["name"] = cptest.Alice.Email }
	})
	w.alice.Login("idp", cptest.Alice.Subject)
	sv, _ := w.invite(trm, "terminal.viewer", "")
	if got := previewTitle(t, preview(w, sv.ID, "198.51.100.50")); got != "Someone is sharing shell with you on Lem" {
		t.Fatalf("title %q", got)
	}
}

func TestInvitationPreviewRateLimited(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, withPreviewDashboard(t))
	sv, _ := w.invite(trm, "terminal.viewer", "")
	for i := range live.PreviewsPerAddr {
		if previewTitle(t, preview(w, noShare, "198.51.100.60")) != "Lem" {
			t.Fatalf("unknown %d", i)
		}
	}
	// Unknown ids count too, so guessing costs the same as fetching.
	if got := previewTitle(t, preview(w, sv.ID, "198.51.100.60")); got != "Lem" {
		t.Fatalf("past the limit: %q", got)
	}
	if got := previewTitle(t, preview(w, sv.ID, "198.51.100.61")); got == "Lem" {
		t.Fatal("another address was limited too")
	}
}

// The generic page, byte for byte, as for an id that never existed.
func sameAsUnknown(t *testing.T, w *sworld, what, id, ip string) {
	t.Helper()
	unknown, r := preview(w, noShare, ip), preview(w, id, ip)
	if previewTitle(t, unknown) != "Lem" || r.Status != unknown.Status || string(r.Body) != string(unknown.Body) {
		t.Fatalf("%s differs from an unknown id: %d %s", what, r.Status, r.Body)
	}
	for _, k := range []string{"Content-Type", "Cache-Control", "Referrer-Policy", "Content-Security-Policy",
		"Content-Length", "X-Robots-Tag"} {
		if r.Header.Get(k) != unknown.Header.Get(k) {
			t.Fatalf("%s: %s %q, unknown %q", what, k, r.Header.Get(k), unknown.Header.Get(k))
		}
	}
}

// Chosen: an email invitation's preview names the sharer and the thing, as a link
// invitation's does, and never the address it was sent to or any other.
func TestInvitationPreviewEmailInvitationNamesOnly(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, withPreviewDashboard(t))
	w.alice.StepUp(cptest.Alice.Subject)
	sv, _ := w.invite(trm, "terminal.viewer", cptest.Bob.Email)
	if sv.State != string(store.ShareInvited) {
		t.Fatalf("state %q", sv.State)
	}
	r := preview(w, sv.ID, "198.51.100.70")
	if got := previewTitle(t, r); got != "Alice is sharing shell with you on Lem" {
		t.Fatalf("title %q", got)
	}
	for _, never := range []string{cptest.Bob.Email, cptest.Alice.Email, "@", w.bobID, sv.ID} {
		if strings.Contains(string(r.Body), never) {
			t.Fatalf("the preview carries %q: %s", never, r.Body)
		}
	}
}

func TestInvitationPreviewOwnerNotActive(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, withPreviewDashboard(t))
	sv, _ := w.invite(trm, "terminal.viewer", "")
	if _, err := w.h.Core.DB.SQL().Exec(`UPDATE users SET status = 'disabled' WHERE id = ?`, w.aliceID); err != nil {
		t.Fatal(err)
	}
	sameAsUnknown(t, w, "a disabled owner's", sv.ID, "198.51.100.71")
}

// A second control plane on the same database, configured otherwise.
func sameDatabase(t *testing.T, w *sworld, opts ...func(*cptest.Setup)) *sworld {
	t.Helper()
	db, key := w.h.Core.Config.DatabasePath, w.h.Core.Config.PermitKeyFile
	opts = append([]func(*cptest.Setup){withPreviewDashboard(t),
		func(s *cptest.Setup) { s.Config.DatabasePath, s.Config.PermitKeyFile = db, key }}, opts...)
	return &sworld{t: t, h: cptest.New(t, opts...)}
}

func TestInvitationPreviewSharingOff(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, withPreviewDashboard(t))
	sv, _ := w.invite(trm, "terminal.viewer", "")
	if previewTitle(t, preview(w, sv.ID, "198.51.100.72")) == "Lem" {
		t.Fatal("named nothing with sharing on")
	}
	sameAsUnknown(t, sameDatabase(t, w), "sharing off", sv.ID, "198.51.100.72")
}

func TestInvitationPreviewAppSharingOff(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionAppSharing, false, withPreviewDashboard(t))
	sv, _ := w.invite(app1, "app.user", "")
	if previewTitle(t, preview(w, sv.ID, "198.51.100.73")) == "Lem" {
		t.Fatal("named nothing with app sharing on")
	}
	// Sharing on, the frames on the dashboard's site: app sharing off.
	sameAsUnknown(t, sameDatabase(t, w, cptest.WithSharing), "app sharing off", sv.ID, "198.51.100.73")
}

// A full table of addresses gives a new one the generic page; none is evicted for it.
func TestInvitationPreviewKeyTableBounded(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false, withPreviewDashboard(t))
	sv, _ := w.invite(trm, "terminal.viewer", "")
	w.h.Core.Hub.FillPreviewAddrs(live.PreviewKeys)
	if got := previewTitle(t, preview(w, sv.ID, "198.51.100.74")); got != "Lem" {
		t.Fatalf("a new address past a full table: %q", got)
	}
}
