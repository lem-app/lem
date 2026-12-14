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

//go:build e2e

package probe

// One world, one test, its steps in order. The expiry share is made before the
// slow steps and checked last, with the control plane stopped, so its five
// minutes run under them. Where frames are same-site with the dashboard, app sharing is off.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	cpturn "github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	pinPort = 18090
	// The engine's guest caps (internal/engine/session/limits.go).
	guestPersonStreams = 64
	guestAppStreams    = 96
	appStreams         = 128
)

type appWorld struct {
	owner, bob, dave, erin *Browser
	ownerAuth              time.Time
	// A guest's connections use a socket of their own, closed when done: the
	// control plane counts a guest connection until its socket closes or its lease lapses.
	ownerSig           *Signal
	bobUse             *Signal
	a, b, ghostMachine string
	// x: machine a's 8080, shared with bob (email) and dave (link); y: 8081, never
	// shared; x2: 8080 shared with bob for five minutes; t: the owner's terminal, shared with bob Can view.
	x, y, x2, t            string
	ownerOrigin, bobOrigin string
	sx, dx, ts             wire.ShareView
	bc, oc                 *Conn

	ran, done map[string]bool

	exp struct {
		share    wire.ShareView
		notAfter time.Time
		ended    chan ended
	}
}

type ended struct {
	what string
	at   time.Time
}

// An upload that got a response was answered, not cut.
const answeredUpload = "upload answered"

func (w *appWorld) run(t *testing.T, name string, f func(t *testing.T)) {
	t.Run(name, func(t *testing.T) {
		w.ran[name] = true
		began := time.Now()
		defer func() { t.Logf("MEASURE: step %s took %s", name, time.Since(began).Round(100*time.Millisecond)) }()
		f(t)
		w.done[name] = true
	})
}

func (w *appWorld) needs(t *testing.T, steps ...string) {
	t.Helper()
	for _, s := range steps {
		if !w.ran[s] {
			t.Skipf("needs the step %s, which -test.run left out", s)
		}
		if !w.done[s] {
			t.Fatalf("the step %s stopped", s)
		}
	}
}

func TestSharingApps(t *testing.T) {
	if os.Getenv("LEM_E2E_BUNDLE") != "" {
		t.Skip("the bundle's world runs with sharing off")
	}
	setup(t)
	_, me := aliceFor(t).Me()
	if !me.Sharing {
		t.Skip("sharing is off on this control plane")
	}
	// The mode is the lane's layout, never /v1/me's word. A site is a name's last
	// two labels: the harness's names are under unlisted TLDs.
	site := func(h string) string {
		l := strings.Split(h, ".")
		return strings.Join(l[max(0, len(l)-2):], ".")
	}
	if site(strings.TrimPrefix(top.CP, "https://")) == site(top.Suffix) {
		appSharingOff(t)
		return
	}
	if !me.AppSharing {
		t.Fatalf("app_sharing off with sharing on and the frames (%s) on another site than the dashboard (%s)", top.Suffix, top.CP)
	}
	w := newAppWorld(t)
	w.run(t, "email", w.email)
	w.run(t, "others", w.others)
	w.run(t, "use", w.use)
	w.run(t, "pools", w.pools)
	w.run(t, "headers", w.headers)
	w.run(t, "methods", w.methods)
	w.run(t, "reach", w.reach)
	w.run(t, "limits", w.limits)
	// Before the slow steps, so the expiry's five minutes run under them;
	// old-engine, with two engine restarts, after them so it never eats the slack.
	w.run(t, "expiry-start", w.expiryStart)
	w.run(t, "relay", w.relay)
	w.run(t, "pin", w.pin)
	w.run(t, "ending", w.ending)
	w.run(t, "expiry-end", w.expiryEnd)
	w.run(t, "expired", w.expired)
	w.run(t, "old-engine", w.oldEngine)
}

// No app share can be made here, so the confirm and guest-connection routes
// have nothing to refuse: internal/cp/live's unit tests plant one.
func appSharingOff(t *testing.T) {
	owner := aliceFor(t)
	sig := owner.Signal()
	m := world.machines["a"]
	app := publish(t, sig, m)
	defer sig.Operation(m, AppDelete(app))
	for _, email := range []string{"", "bob@lem.test"} {
		uniform(t, fmt.Sprintf("an app's share (email %q) where the frames are same-site with the dashboard", email), func(id string) (int, []byte) {
			return raw(t, owner, http.MethodPost, "/v1/shares", &wire.ShareCreateRequest{MachineID: m, Resource: id, Role: RoleAppUser, Email: email})
		}, app, otherID(t, app))
	}
	// Terminal sharing is on: the gate is the app's alone.
	trm := createTerminal(t, sig, m, "apps-off")
	st, code, c := owner.Invite(wire.ShareCreateRequest{MachineID: m, Resource: trm, Role: RoleViewer})
	if st != http.StatusCreated {
		t.Fatalf("a terminal's share on the same-site deployment: %d %s", st, code)
	}
	_, _ = owner.EndShare(c.Share.ID, "revoke")
}

func newAppWorld(t *testing.T) *appWorld {
	w := &appWorld{ran: map[string]bool{}, done: map[string]bool{}}
	w.owner = NewBrowser(t, top)
	w.owner.Login(alice)
	w.ownerAuth = time.Now()
	for _, u := range []struct {
		b   **Browser
		sub string
	}{{&w.bob, bob}, {&w.dave, dave}, {&w.erin, erin}} {
		*u.b = NewBrowser(t, top)
		(*u.b).Login(u.sub)
	}
	w.a, w.b = world.machines["a"], world.machines["b"]
	w.ghostMachine = otherID(t, w.a)
	w.ownerSig = w.owner.Signal()
	w.x = publishPort(t, w.ownerSig, w.a, appPort)
	w.y = publishPort(t, w.ownerSig, w.a, sidePort)
	w.x2 = publishPort(t, w.ownerSig, w.a, appPort)
	w.t = createTerminal(t, w.ownerSig, w.a, "apps-owner")
	t.Cleanup(func() {
		// A socket of its own: the control plane's restart (expiry-end) ended the world's.
		sig, _, err := w.owner.DialSignal(nil)
		if err != nil {
			t.Errorf("cleanup: signaling: %v", err)
			return
		}
		defer sig.Close()
		for _, id := range []string{w.x, w.y, w.x2} {
			sig.Operation(w.a, AppDelete(id))
		}
	})
	w.ownerOrigin = labelOrigin(t, w.owner.UserID, w.a, w.x)
	return w
}

func (w *appWorld) stepUp(t *testing.T) {
	t.Helper()
	as(t, w.owner).StepUp()
	w.ownerAuth = time.Now()
}

func (w *appWorld) invite(t *testing.T, machine, app, email string, lifetime int64) (wire.ShareView, string) {
	t.Helper()
	st, code, c := as(t, w.owner).Invite(wire.ShareCreateRequest{MachineID: machine, Resource: app, Role: RoleAppUser, Email: email, Lifetime: lifetime})
	if st != http.StatusCreated || c.Share.State != "invited" || c.Share.Role != RoleAppUser {
		t.Fatalf("POST /v1/shares (app %s): %d %s %+v", app, st, code, c.Share)
	}
	return c.Share, c.Token
}

func (w *appWorld) shown(t *testing.T, id string) wire.ShareView {
	t.Helper()
	s, ok := Find(as(t, w.owner).Shares(), id)
	if !ok {
		t.Fatalf("the owner's list lacks %s", id)
	}
	return s
}

func (w *appWorld) confirm(t *testing.T, id string) wire.ShareView {
	t.Helper()
	w.stepUp(t)
	st, code, s := as(t, w.owner).Confirm(id, Terms(w.shown(t, id)))
	if st != http.StatusOK || s.State != "active" || s.NotAfter == nil {
		t.Fatalf("confirm: %d %s %+v", st, code, s)
	}
	return s
}

func (w *appWorld) shareWith(t *testing.T, who *Browser, machine, app string, lifetime int64) wire.ShareView {
	t.Helper()
	s, tok := w.invite(t, machine, app, "", lifetime)
	accept(t, who, wire.InvitationRequest{Token: tok})
	return w.confirm(t, s.ID)
}

func guestOf(t *testing.T, sig *Signal, s wire.ShareView, o ConnOpts) *Conn {
	t.Helper()
	o.ShareID = s.ID
	c, err := sig.Connect(s.MachineID, s.Resource, o)
	if err != nil {
		t.Fatalf("a guest connection under %s: %v", s.ID, err)
	}
	return c
}

func labelOrigin(t *testing.T, user, machine, app string) string {
	t.Helper()
	host, err := protocol.OriginHost(top.CP, user, machine, app, top.Suffix)
	if err != nil {
		t.Fatal(err)
	}
	return "https://" + host
}

type seenRecord struct {
	Method, Path, Query, Origin, Cookie, Host string
}

func seenOn(t *testing.T, c *Conn, app string) []seenRecord {
	t.Helper()
	_, body, err := c.Get(app, "/_seen", nil)
	if err != nil {
		t.Fatalf("GET /_seen: %v", err)
	}
	var out []seenRecord
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("/_seen: %v %s", err, body)
	}
	return out
}

type appHeaders struct {
	Headers map[string][]string `json:"headers"`
	Remote  string              `json:"remote"`
	Host    string              `json:"host"`
	Port    string              `json:"port"`
}

func headersOn(t *testing.T, c *Conn, app string, hdr map[string]string) appHeaders {
	t.Helper()
	r, body, err := c.Get(app, "/headers", hdr)
	if err != nil || r.Status != http.StatusOK {
		t.Fatalf("GET /headers: %v %+v %s", err, r, body)
	}
	var h appHeaders
	if err := json.Unmarshal(body, &h); err != nil {
		t.Fatalf("/headers: %v %s", err, body)
	}
	return h
}

func openSSE(c *Conn, app string) (*Response, error) {
	r, err := c.HTTP(app, "GET", "/sse", map[string]string{"accept": "text/event-stream"}, nil, 0)
	if err != nil {
		return nil, err
	}
	if r.Status != http.StatusOK {
		return nil, fmt.Errorf("SSE: status %d", r.Status)
	}
	return r, nil
}

func getStatus(c *Conn, app, path string) (int, string, error) {
	r, body, err := c.Get(app, path, nil)
	if err != nil {
		return 0, "", err
	}
	return r.Status, string(body), nil
}

// A quiet wait is not an end.
func wsEnded(ws *WebSocket) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			if _, closed, err := ws.Recv(time.Minute); closed || (err != nil && err.Error() != "timed out") {
				return
			}
		}
	}()
	return done
}

func presenceHas(p wire.PresenceResponse, user, resource, mode string) bool {
	for _, x := range p.AttachedBy {
		if x.UserID == user && x.Resource == resource && x.Mode == mode {
			return true
		}
	}
	return false
}

func (w *appWorld) email(t *testing.T) {
	grant := regexp.MustCompile(`resources: share\.grant op_[0-9A-Z]+ ` + w.x + `: succeeded`)
	grants := func() int { return len(grant.FindAllString(top.Log("a-engine.log"), -1)) }
	if n := grants(); n != 0 {
		t.Fatalf("precondition: the engine granted X %d times before any share", n)
	}
	w.stepUp(t)
	s, _ := w.invite(t, w.a, w.x, "bob@lem.test", 0)
	if !s.Addressed || s.Upstream == nil || s.Upstream.Port != appPort {
		t.Fatalf("the invitation as made: %+v (upstream %+v)", s, s.Upstream)
	}
	st, code, look := as(t, w.bob).Invitation("lookup", wire.InvitationRequest{ShareID: s.ID})
	if st != http.StatusOK || look.Role != RoleAppUser || look.Resource != w.x || look.OwnerName != "Alice" || !look.Addressed {
		t.Fatalf("bob's lookup: %d %s %+v", st, code, look)
	}
	act := acceptGiven(t, w.bob, wire.InvitationRequest{ShareID: s.ID})
	if d := time.Until(time.UnixMilli(*act.NotAfter)); d < 7*24*time.Hour-time.Minute || d > 7*24*time.Hour+time.Minute {
		t.Errorf("a Can use share's default lifetime: not_after in %s", d)
	}
	Eventually(t, 10*time.Second, "the engine's share.grant for X", func() bool { return grants() >= 1 })
	got := w.shown(t, s.ID)
	if got.State != "active" || got.GranteeID != w.bob.UserID || got.Role != RoleAppUser || !got.JoinedNotice ||
		got.Upstream == nil || got.Upstream.Port != appPort {
		t.Errorf("the owner's view of the share given on acceptance: %+v", got)
	}
	_, _ = as(t, w.owner).EndShare(s.ID, "dismiss")
	theirs, ok := Find(as(t, w.bob).Shared(), s.ID)
	if !ok || theirs.State != "active" || theirs.Upstream == nil || theirs.Upstream.Port != appPort || theirs.Held != "" {
		t.Errorf("bob's Shared with me: %+v (upstream %+v)", theirs, theirs.Upstream)
	}
	if n := grants(); n != 1 {
		t.Errorf("the engine granted X %d times for one invitation accepted once", n)
	}
	w.sx = act
}

func (w *appWorld) others(t *testing.T) {
	s, tok := (&shareWorld{owner: w.owner}).invite(t, w.a, w.t, RoleViewer, "", 0)
	accept(t, w.bob, wire.InvitationRequest{Token: tok})
	w.ts = w.confirm(t, s.ID)
	w.dx = w.shareWith(t, w.dave, w.a, w.x, 0)
}

func (w *appWorld) use(t *testing.T) {
	w.needs(t, "email")
	w.bobOrigin = labelOrigin(t, w.bob.UserID, w.a, w.x)
	// A precondition for the POST pair below (the engine's check), not a check itself.
	if w.bobOrigin == w.ownerOrigin {
		t.Fatalf("precondition: bob's label for X is the owner's: %s", w.bobOrigin)
	}
	w.bobUse = w.bob.Signal()
	c := guestOf(t, w.bobUse, w.sx, ConnOpts{})
	if c.Created.Mode != "" {
		t.Errorf("an app guest connection's mode %q (none, as the owner's)", c.Created.Mode)
	}
	r, body, err := c.Get(w.x, "/", nil)
	first := time.Now()
	if err != nil || r.Status != http.StatusOK || !bytes.Contains(body, []byte("lem e2e testapp")) {
		t.Fatalf("bob's GET / of X: %v %+v %q", err, r, body)
	}
	w.bc = c
	var p wire.PresenceResponse
	for {
		_, p = as(t, w.owner).Presence(w.a, "")
		if presenceHas(p, w.bob.UserID, w.x, "use") {
			t.Logf("MEASURE: the owner saw bob using X %s after his first request", time.Since(first).Round(10*time.Millisecond))
			break
		}
		if time.Since(first) > presenceWithin {
			t.Errorf("%s after bob's first request, the owner's presence does not list him using X: %+v", presenceWithin, p)
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if st, bp := as(t, w.bob).Presence("", w.sx.ID); st != http.StatusOK || !presenceHas(bp, w.bob.UserID, w.x, "use") {
		t.Errorf("bob's presence of his share: %d %+v", st, bp)
	} else {
		for _, x := range bp.AttachedBy {
			if x.Resource != w.x {
				t.Errorf("bob's presence of his share of X shows another resource: %+v", x)
			}
		}
	}
	m := mark()
	for _, x := range []struct {
		what, tag, origin string
		want              int
	}{{"bob's own label", "own", w.bobOrigin, http.StatusOK}, {"the owner's label", "foreign", w.ownerOrigin, http.StatusForbidden}} {
		r, err := c.HTTP(w.x, "POST", "/post-target?"+m+"-"+x.tag, map[string]string{"origin": x.origin}, strings.NewReader("x"), 1)
		if err != nil {
			t.Fatalf("bob's POST with %s: %v", x.what, err)
		}
		_, _ = r.ReadAll()
		if r.Status != x.want {
			t.Errorf("bob's POST with Origin %s got %d, want %d", x.what, r.Status, x.want)
		}
	}
	var own, foreign int
	for _, s := range seenOn(t, c, w.x) {
		switch s.Query {
		case m + "-own":
			own++
			if s.Origin != "http://127.0.0.1:8080" {
				t.Errorf("the app saw bob's Origin as %q, not the upstream's", s.Origin)
			}
		case m + "-foreign":
			foreign++
		}
	}
	if own != 1 || foreign != 0 {
		t.Errorf("the app saw bob's own-label POST %d times and the owner's-label one %d times (want 1, 0)", own, foreign)
	}
	ws, err := c.OpenWebSocket(w.x, "/ws", map[string]string{"origin": w.bobOrigin})
	if err != nil {
		t.Fatalf("bob's WebSocket to X: %v", err)
	}
	_ = ws.SendText("hello from the guest")
	if msg, closed, err := ws.Recv(10 * time.Second); err != nil || closed || string(msg) != "hello from the guest" {
		t.Errorf("bob's WebSocket echo: %q %v %v", msg, closed, err)
	}
	_ = ws.Close()
}

func (w *appWorld) pools(t *testing.T) {
	w.needs(t, "use")
	var err error
	if w.oc, err = w.ownerSig.Connect(w.a, w.x, ConnOpts{}); err != nil {
		t.Fatal(err)
	}
	peers := func(c *Conn, n int) map[string]bool {
		out := map[string]bool{}
		for range n {
			out[headersOn(t, c, w.x, nil).Remote] = true
		}
		return out
	}
	owner := peers(w.oc, 3)
	guest := peers(w.bc, 3)
	owner2 := peers(w.oc, 2)
	t.Logf("upstream peers: the owner's %v then %v, bob's %v", owner, owner2, guest)
	for p := range guest {
		if owner[p] || owner2[p] {
			t.Errorf("bob's request reached the app on the owner's upstream connection %s", p)
		}
	}
}

func (w *appWorld) headers(t *testing.T) {
	w.needs(t, "pools")
	keep := "kept-" + mark()
	forged := map[string]string{
		"Lem-Visitor-Email": "bob@lem.test", "lem-user": w.bob.UserID, "LEM-GUEST": "1", "Lem_Visitor_Name": "Bob",
		"lem_grant": w.sx.ID, "X-Lem-Token": "x", "x_lem_user": w.bob.UserID,
		"X-Forwarded-For": "203.0.113.9", "X_Forwarded_Host": "evil.test", "Forwarded": "for=203.0.113.9;host=evil.test",
		"X-Real-IP": "203.0.113.9", "x_real_ip": "203.0.113.9", "X-Keep": keep,
	}
	g := headersOn(t, w.bc, w.x, forged)
	o := headersOn(t, w.oc, w.x, forged)
	if v := g.Headers["X-Keep"]; len(v) != 1 || v[0] != keep {
		t.Fatalf("precondition: the app's record of an ordinary header: %v", g.Headers)
	}
	host := strings.TrimPrefix(w.bobOrigin, "https://")
	for name, vs := range g.Headers {
		n := strings.ReplaceAll(strings.ToLower(name), "_", "-")
		if strings.HasPrefix(n, "lem-") || strings.HasPrefix(n, "x-lem-") || strings.HasPrefix(n, "x-forwarded-") || n == "forwarded" || n == "x-real-ip" {
			t.Errorf("the app received %s: %q from the guest", name, vs)
		}
		for _, v := range vs {
			for _, id := range []string{w.bob.UserID, "bob@lem.test", "Bob", host, w.sx.ID, w.bobOrigin} {
				if strings.Contains(v, id) {
					t.Errorf("the app's %s names the guest (%q)", name, v)
				}
			}
		}
	}
	if !reflect.DeepEqual(g.Headers, o.Headers) || g.Host != o.Host || g.Host != "127.0.0.1:8080" {
		t.Errorf("the app tells the guest's request from the owner's: guest %s %v, owner %s %v", g.Host, g.Headers, o.Host, o.Headers)
	}
	if !strings.HasPrefix(g.Remote, "127.0.0.1:") {
		t.Errorf("the guest's request reached the app from %s", g.Remote)
	}
}

// Each is refused where it is checked first: the method in the host's SYN
// check (internal/engine/host/streams.go), an override in the upstream (a fixed 502).
func (w *appWorld) methods(t *testing.T) {
	w.needs(t, "pools")
	m := mark()
	send := func(c *Conn, method, path string, hdr map[string]string) (*Response, error) {
		if method == "POST" {
			return c.HTTP(w.x, method, path, hdr, strings.NewReader("x"), 1)
		}
		return c.HTTP(w.x, method, path, hdr, nil, 0)
	}
	refusedMethod := func(c *Conn, what, method, path string) {
		t.Helper()
		r, err := send(c, method, path, nil)
		if err == nil {
			_, _ = r.ReadAll()
			t.Errorf("%s: %d, want the invalid_argument reset", what, r.Status)
			return
		}
		if !isReset(err, "invalid_argument") {
			t.Errorf("%s: %v, want the invalid_argument reset", what, err)
		}
	}
	refusedOverride := func(c *Conn, what, path string, hdr map[string]string) {
		t.Helper()
		r, err := send(c, "POST", path, hdr)
		if err != nil {
			t.Errorf("%s: %v, want the upstream's refusal (502 upstream unavailable)", what, err)
			return
		}
		b, _ := r.ReadAll()
		if r.Status != http.StatusBadGateway || string(b) != "upstream unavailable" {
			t.Errorf("%s: %d %q, want the upstream's refusal (502 upstream unavailable)", what, r.Status, b)
		}
	}
	for i, meth := range []string{"CONNECT", "connect", "TRACE", "Trace", "TRACK", "track"} {
		refusedMethod(w.bc, "bob's "+meth, meth, fmt.Sprintf("/whoami?meth-%s-%d", m, i))
	}
	refusedMethod(w.oc, "the owner's CONNECT", "CONNECT", "/whoami?meth-"+m+"-owner")
	for i, h := range []map[string]string{
		{"X-HTTP-Method-Override": "CONNECT"}, {"x-http-method": "TRACE"}, {"X_Method_Override": "track"},
		{"X-HTTP-Method-Override": "GET, TRACE"}, {"x_http_method_override": "Connect"},
	} {
		h["origin"] = w.bobOrigin
		refusedOverride(w.bc, fmt.Sprintf("bob's POST with %v", h), fmt.Sprintf("/post-target?ov-%s-%d", m, i), h)
	}
	r, err := w.bc.HTTP(w.x, "POST", "/post-target?ov-"+m+"-ok", map[string]string{"X-HTTP-Method-Override": "DELETE", "origin": w.bobOrigin}, strings.NewReader("x"), 1)
	if err != nil || r.Status != http.StatusOK {
		t.Fatalf("precondition: an override naming DELETE: %v %+v", err, r)
	}
	_, _ = r.ReadAll()
	ok := false
	for _, s := range seenOn(t, w.bc, w.x) {
		switch {
		case s.Query == "ov-"+m+"-ok":
			ok = true
		case strings.HasPrefix(s.Query, "meth-"+m+"-"), strings.HasPrefix(s.Query, "ov-"+m+"-"):
			t.Errorf("a refused method reached the app: %s %s?%s", s.Method, s.Path, s.Query)
		}
	}
	if !ok {
		t.Errorf("precondition: the app's record lacks the DELETE override's POST")
	}
}

func (w *appWorld) reach(t *testing.T) {
	w.needs(t, "use", "others")
	for _, x := range []struct {
		what string
		syn  any
	}{
		{"the owner's other app (her 8081)", map[string]any{"type": "http", "resource": w.y, "method": "GET", "pathname": "/whoami"}},
		{"a WebSocket to the owner's other app", map[string]any{"type": "websocket", "resource": w.y, "pathname": "/ws", "headers": map[string]string{}}},
		{"the owner's third app (X2, not shared yet)", map[string]any{"type": "http", "resource": w.x2, "method": "GET", "pathname": "/"}},
		{"a view of the owner's terminal", map[string]any{"type": "terminal", "resource": w.t, "mode": "view", "cols": 80, "rows": 24}},
		{"control of the owner's terminal", map[string]any{"type": "terminal", "resource": w.t, "mode": "control", "cols": 80, "rows": 24}},
	} {
		refused(t, w.bc, x.what, x.syn)
	}
	for _, x := range []struct {
		what string
		syn  any
	}{
		{"an app that does not exist", map[string]any{"type": "http", "resource": otherID(t, w.x), "method": "GET", "pathname": "/"}},
		{"a shell", map[string]any{"type": "shell", "pty": true}},
		{"a TCP stream", map[string]any{"type": "tcp", "host": "127.0.0.1", "port": sidePort}},
		{"a file", map[string]any{"type": "file", "op": "get", "path": "/etc/passwd"}},
	} {
		if err := notFound(w.bc, x.syn); err != nil {
			t.Errorf("%s under bob's guest connection: %v, want the uniform not_found", x.what, err)
		}
	}
	for _, h := range []string{"127.0.0.1:8081", "localhost:8081", "[::1]:8081", "upstream.test:8081"} {
		for _, p := range []string{"/" + h + "/whoami", "//" + h + "/whoami", "http://" + h + "/whoami", "/http://" + h + "/whoami"} {
			r, err := w.bc.HTTP(w.x, "GET", p, nil, nil, 0)
			if err != nil {
				continue // refused before the upstream
			}
			if b, _ := r.ReadAll(); bytes.Contains(b, []byte(`"port":"8081"`)) {
				t.Errorf("bob's path %q reached the 8081 listener", p)
			}
		}
		_, body, err := w.bc.Get(w.x, "/whoami", map[string]string{"host": h, "x-forwarded-host": h, "x-forwarded-port": "8081", "forwarded": "host=" + h})
		if err != nil || !bytes.Contains(body, []byte(`"port":"8080"`)) || !bytes.Contains(body, []byte(`"host":"127.0.0.1:8080"`)) {
			t.Errorf("bob's Host %s: the request reached another listener or the app saw another Host: %s %v", h, body, err)
		}
	}
	tc := guestOf(t, as(t, w.bob).Signal(), w.ts, ConnOpts{})
	refused(t, tc, "X under his terminal share's connection", map[string]any{"type": "http", "resource": w.x, "method": "GET", "pathname": "/"})
	tc.Close()

	ghost, tsGhost := otherID(t, w.sx.ID), otherID(t, w.ts.ID)
	uniform(t, "bob's connection under the app share to the owner's other app", func(id string) (int, []byte) { return guestCall(t, w.bob, w.a, w.y, id) }, w.sx.ID, ghost)
	uniform(t, "bob's connection under the app share to the owner's terminal", func(id string) (int, []byte) { return guestCall(t, w.bob, w.a, w.t, id) }, w.sx.ID, ghost)
	uniform(t, "bob's connection under the app share on machine b", func(id string) (int, []byte) { return guestCall(t, w.bob, w.b, w.x, id) }, w.sx.ID, ghost)
	uniform(t, "bob's connection under the terminal share to the app", func(id string) (int, []byte) { return guestCall(t, w.bob, w.a, w.x, id) }, w.ts.ID, tsGhost)
	ops := map[string]func(m string) any{
		"app.create": func(m string) any { return AppCreate(m, "pwned", sidePort) },
		"app.delete": func(string) any { return AppDelete(w.x) },
		"app.rename": func(string) any {
			return &wire.AppRename{Key: ULID(), Kind: "app.rename", Target: wire.Ref{Kind: "app", ID: w.x}, Args: wire.RenameArgs{Label: "pwned"}}
		},
		"app.discover": func(m string) any { d, _ := AppDiscover(t, m); return d },
	}
	for name, doc := range ops {
		uniform(t, "bob's "+name+" on the owner's machine", func(id string) (int, []byte) {
			d, err := wire.Encode(wire.ChanOperation, doc(id))
			if err != nil {
				t.Fatal(err)
			}
			return raw(t, w.bob, http.MethodPost, "/v1/operations", &wire.OperationCreateRequest{MachineID: id, Request: protocol.EncodeBase64URL(d)})
		}, w.a, w.ghostMachine)
	}
	uniform(t, "bob's share of X with dave", func(id string) (int, []byte) {
		return raw(t, w.bob, http.MethodPost, "/v1/shares", &wire.ShareCreateRequest{MachineID: id, Resource: w.x, Role: RoleAppUser, Email: "dave@lem.test"})
	}, w.a, w.ghostMachine)
	for _, how := range []string{"confirm", "revoke", "repin"} {
		var body any
		if how == "confirm" {
			body = &wire.ShareConfirmRequest{GranteeID: w.bob.UserID, Role: RoleAppUser, Lifetime: w.sx.Lifetime}
		}
		uniform(t, "bob's "+how+" of the app share he holds (the owner's call)", func(id string) (int, []byte) {
			return raw(t, w.bob, http.MethodPost, "/v1/shares/"+id+"/"+how, body)
		}, w.sx.ID, ghost)
	}
	uniform(t, "dave's connection to X under bob's share (dave holds his own)", func(id string) (int, []byte) { return guestCall(t, w.dave, w.a, w.x, id) }, w.sx.ID, ghost)
	uniform(t, "erin's connection to X under bob's share", func(id string) (int, []byte) { return guestCall(t, w.erin, w.a, w.x, id) }, w.sx.ID, ghost)
	uniform(t, "erin's connection to X under dave's share", func(id string) (int, []byte) { return guestCall(t, w.erin, w.a, w.x, id) }, w.dx.ID, otherID(t, w.dx.ID))
	uniform(t, "erin's presence of bob's share", func(id string) (int, []byte) {
		return raw(t, w.erin, http.MethodGet, "/v1/shared/"+id+"/presence", nil)
	}, w.sx.ID, ghost)
	if ss := as(t, w.erin).Shared(); len(ss) != 0 {
		t.Errorf("erin's Shared with me: %+v", ss)
	}
	if got := w.shown(t, w.sx.ID); got.State != "active" {
		t.Errorf("bob's share after the attempts: %+v", got)
	}
}

// 5 guest connections per app in e2e/config/control.json; the owner keeps the
// rest of the app's 128 streams past the guests' 96.
func (w *appWorld) limits(t *testing.T) {
	w.needs(t, "pools", "others")
	bc2 := guestOf(t, w.bobUse, w.sx, ConnOpts{})
	if _, err := w.bobUse.Mint(w.a, w.x, ConnOpts{ShareID: w.sx.ID}); !isLimit(err, "guest_connections_per_person") {
		t.Errorf("bob's third guest connection to X: %v, want 429 limit_reached guest_connections_per_person", err)
	}
	dsig := as(t, w.dave).Signal()
	dc := guestOf(t, dsig, w.dx, ConnOpts{})
	open := func(c *Conn, who string, n int) {
		t.Helper()
		for i := range n {
			if _, err := openSSE(c, w.x); err != nil {
				t.Fatalf("%s's stream %d of %d: %v", who, i+1, n, err)
			}
		}
	}
	half := guestPersonStreams / 2
	open(w.bc, "bob", half)
	open(bc2, "bob", half)
	if _, err := openSSE(w.bc, w.x); !isReset(err, "busy") {
		t.Errorf("bob's stream past his %d on X: %v, want the busy reset", guestPersonStreams, err)
	}
	open(dc, "dave", guestAppStreams-guestPersonStreams)
	if _, err := openSSE(dc, w.x); !isReset(err, "busy") {
		t.Errorf("a guest stream past all guests' %d on X: %v, want the busy reset", guestAppStreams, err)
	}
	for i := range appStreams - guestAppStreams {
		if _, err := openSSE(w.oc, w.x); err != nil {
			t.Errorf("with guests holding %d streams of X, the owner's stream %d of his reserve: %v", guestAppStreams, i+1, err)
			break
		}
	}
	// bob's 2, dave's 2 and erin's first make the plan's 5; erin's second is one past it.
	dc2 := guestOf(t, dsig, w.dx, ConnOpts{})
	ex := w.shareWith(t, w.erin, w.a, w.x, 0)
	esig := as(t, w.erin).Signal()
	ec := guestOf(t, esig, ex, ConnOpts{})
	if _, err := esig.Mint(w.a, w.x, ConnOpts{ShareID: ex.ID}); !isLimit(err, "guest_connections") {
		t.Errorf("a sixth guest connection to X (the plan's guest_connections is 5): %v, want 429 limit_reached guest_connections", err)
	}
	for _, c := range []*Conn{w.bc, bc2, dc, dc2, ec, w.oc} {
		c.Close()
	}
	w.bc, w.oc = nil, nil
	w.bobUse.Close()
	dsig.Close()
	esig.Close()
	if st, code := as(t, w.owner).EndShare(ex.ID, "revoke"); st != http.StatusNoContent {
		t.Errorf("revoke erin's share: %d %s", st, code)
	}
}

type pools struct{ own, shared int64 }

func usageOf(t *testing.T, b *Browser) (pools, int) {
	t.Helper()
	var u wire.RelayUsageResponse
	st, _ := as(t, b).API(http.MethodGet, "/v1/relay/usage", nil, "relay.usage.response", &u)
	var p pools
	if u.Own != nil {
		p.own = u.Own.Used
	}
	if u.Shared != nil {
		p.shared = u.Shared.Used
	}
	return p, st
}

// A guest's relayed traffic goes to his shared pool, never his own (what his
// own machines need) and never the owner's.
func (w *appWorld) relay(t *testing.T) {
	w.needs(t, "email")
	// No meter is a 404; anything else is an answer or a failure, never a skip.
	if _, st := usageOf(t, w.bob); st == http.StatusNotFound {
		t.Skip("no relay meter on this control plane")
	}
	pooled := func(b *Browser) pools {
		t.Helper()
		v, st := usageOf(t, b)
		if st != http.StatusOK {
			t.Fatalf("GET /v1/relay/usage as %s: %d", b.Sub, st)
		}
		return v
	}
	used := func(b *Browser) int64 { return pooled(b).shared }
	// Two reports' worth of nothing new, so what an earlier test relayed is
	// counted before the baseline.
	settled := func(b *Browser) pools {
		last := pools{-1, -1}
		var v pools
		Eventually(t, 2*time.Minute, b.Sub+"'s relay usage to settle", func() bool {
			v = pooled(b)
			if v == last {
				return true
			}
			last = v
			time.Sleep(12 * time.Second) // the meter reports every 10 s
			return false
		})
		return v
	}
	o0, bp0 := settled(w.owner), settled(w.bob)
	b0 := bp0.shared
	c := guestOf(t, as(t, w.bob).Signal(), w.sx, ConnOpts{Transport: "relay", RelayOnly: true})
	if p, _ := c.Path(); p != "relay" {
		t.Fatalf("precondition: bob's relay-only connection's path %q", p)
	}
	// The credentials a guest connection hands the frame carry his shared handle,
	// never his own, so what the app harvests fills his shared pool only.
	_, bobMe := as(t, w.bob).Me()
	secret := os.Getenv("LEM_E2E_TURN_SECRET")
	if h := handleOf(t, credFrom(t, c.Created.ICEServers).User); secret != "" &&
		(h != cpturn.SharedHandle(secret, bobMe.User.ID) || h == cpturn.Handle(secret, bobMe.User.ID)) {
		t.Fatalf("bob's guest connection's TURN handle %s is not his shared handle", h)
	}
	const mb = 8
	r, err := c.HTTP(w.x, "GET", fmt.Sprintf("/download?mb=%d&seed=11", mb), nil, nil, 0)
	if err != nil || r.Status != http.StatusOK {
		t.Fatalf("bob's relayed download: %v %+v", err, r)
	}
	n, err := io.Copy(io.Discard, r.Body)
	if err != nil || n != mb<<20 {
		t.Fatalf("bob's relayed download: %d bytes, %v", n, err)
	}
	c.Close()
	Eventually(t, 2*time.Minute, "bob's shared relay usage to count his download", func() bool {
		return used(w.bob)-b0 >= mb<<20
	})
	b1 := used(w.bob)
	// Another report's worth for anything counted elsewhere to show.
	time.Sleep(12 * time.Second)
	o1, bp1 := pooled(w.owner), pooled(w.bob)
	t.Logf("MEASURE: bob's %d MiB relayed download: bob's shared pool +%d, his own +%d; the owner's own +%d, shared +%d",
		mb, b1-b0, bp1.own-bp0.own, o1.own-o0.own, o1.shared-o0.shared)
	if d := (o1.own - o0.own) + (o1.shared - o0.shared); d >= 1<<20 {
		t.Errorf("the guest's relayed download counted %d bytes to the owner's allowances", d)
	}
	if d := bp1.own - bp0.own; d >= 1<<20 {
		t.Errorf("the guest's relayed download through a share counted %d bytes to the guest's own pool", d)
	}
}

// expiry-end checks that the engine ends these at not_after, the control plane down.
func (w *appWorld) expiryStart(t *testing.T) {
	s := w.shareWith(t, w.bob, w.a, w.x2, expiryLifetime)
	w.exp.share = s
	w.exp.notAfter = time.UnixMilli(*s.NotAfter)
	c := guestOf(t, w.bob.Signal(), s, ConnOpts{})
	ws, err := c.OpenWebSocket(w.x2, "/ws", map[string]string{"origin": labelOrigin(t, w.bob.UserID, w.a, w.x2)})
	if err != nil {
		t.Fatal(err)
	}
	sse, err := openSSE(c, w.x2)
	if err != nil {
		t.Fatal(err)
	}
	// Not X, though he holds a share of it too (sx, active).
	refused(t, c, "X under the X2 share's connection", map[string]any{"type": "http", "resource": w.x, "method": "GET", "pathname": "/"})
	w.exp.ended = make(chan ended, 3)
	go func() {
		<-c.Dead()
		w.exp.ended <- ended{"connection", time.Now()}
	}()
	go func() {
		buf := make([]byte, 4096)
		for {
			if _, err := sse.Body.Read(buf); err != nil {
				w.exp.ended <- ended{"event stream", time.Now()}
				return
			}
		}
	}()
	// Every 20 s, since an idle WebSocket would test another timeout.
	go func() {
		tick := time.NewTicker(20 * time.Second)
		defer tick.Stop()
		for {
			if err := ws.SendText("still here"); err != nil {
				w.exp.ended <- ended{"WebSocket", time.Now()}
				return
			}
			deadline := time.Now().Add(20 * time.Second)
			for time.Now().Before(deadline) {
				if _, closed, err := ws.Recv(time.Until(deadline)); closed || (err != nil && err.Error() != "timed out") {
					w.exp.ended <- ended{"WebSocket", time.Now()}
					return
				}
			}
			<-tick.C
		}
	}()
}

type shell struct {
	t   *testing.T
	trm *Terminal
}

// The end mark is computed by the shell, so the typed line's echo does not match.
func (s *shell) run(cmd string) {
	s.t.Helper()
	m := mark()
	_ = s.trm.Type(cmd + "; echo end-$((6*7))-" + m + "\r")
	if out, err := s.trm.Until("end-42-"+m, 30*time.Second, func(o string) bool { return strings.Contains(Plain(o), "\nend-42-"+m) }); err != nil {
		s.t.Fatalf("%s: %v\n%q", cmd, err, Plain(out)[max(0, len(Plain(out))-600):])
	}
}

// Waits for the app's own listening log line, which a co-listener also prints.
func (s *shell) start(v, dir, args string) {
	s.t.Helper()
	from := len(s.trm.Output())
	_ = s.trm.Type(fmt.Sprintf("(cd %s && exec env REUSEPORT=1 PORTS=%d LISTEN_HOST=127.0.0.1 testapp %s) & %s=$!\r", dir, pinPort, args, v))
	if out, err := s.trm.Until("the test app's start", 30*time.Second, func(o string) bool {
		return strings.Contains(o[from:], fmt.Sprintf("testapp listening on 127.0.0.1:%d", pinPort))
	}); err != nil {
		s.t.Fatalf("start %s %s: %v\n%q", dir, args, err, Plain(out[from:]))
	}
}

func (s *shell) stop(v string) {
	s.t.Helper()
	s.run(fmt.Sprintf("kill $%s; wait $%s 2>/dev/null", v, v))
}

func (w *appWorld) pin(t *testing.T) {
	osig := as(t, w.owner).Signal()
	oc, err := osig.Connect(w.a, w.t, ConnOpts{})
	if err != nil {
		t.Fatal(err)
	}
	defer oc.Close()
	trm, err := oc.OpenTerminal(w.t, 200, 50)
	if err != nil {
		t.Fatal(err)
	}
	sh := &shell{t: t, trm: trm}
	sh.run("mkdir -p /tmp/pinA /tmp/pinB && cd /tmp")
	sh.start("pa", "/tmp/pinA", "")
	p := publishPort(t, osig, w.a, pinPort)
	deleted := false
	defer func() {
		_ = trm.Type("kill $pa $pb 2>/dev/null\r")
		if !deleted {
			osig.Operation(w.a, AppDelete(p))
		}
	}()
	w.stepUp(t)
	inv, _ := w.invite(t, w.a, p, "bob@lem.test", 0)
	s := acceptGiven(t, w.bob, wire.InvitationRequest{ShareID: inv.ID})
	pc := guestOf(t, as(t, w.bob).Signal(), s, ConnOpts{})
	opc, err := osig.Connect(w.a, p, ConnOpts{})
	if err != nil {
		t.Fatal(err)
	}
	defer opc.Close()
	origin := labelOrigin(t, w.bob.UserID, w.a, p)
	// The engine checks the program at most once a second per app and share: the
	// first request a second after the last one is checked.
	var lastGuest time.Time
	guestGet := func() (int, string, error) {
		defer func() { lastGuest = time.Now() }()
		return getStatus(pc, p, "/")
	}
	if st, body, err := guestGet(); st != http.StatusOK || err != nil {
		t.Fatalf("precondition: bob's GET of the pinned program: %d %q %v", st, body, err)
	}
	// Once the program changed, a guest is never served it (unless any200: a
	// co-listener may share the old one's connections until the check).
	heldWithin := func(what string, d time.Duration, any200 bool) {
		t.Helper()
		time.Sleep(time.Until(lastGuest.Add(1100 * time.Millisecond)))
		start := time.Now()
		for time.Since(start) < d {
			st, body, err := guestGet()
			switch {
			case err == nil && st == http.StatusBadGateway && body == wire.AppChangedText:
				t.Logf("MEASURE: %s: bob held %s after", what, time.Since(start).Round(10*time.Millisecond))
				return
			case err == nil && st == http.StatusOK && !any200:
				t.Errorf("%s: bob was served the changed program", what)
				return
			}
			time.Sleep(250 * time.Millisecond)
		}
		t.Errorf("%s: bob was not held within %s", what, d)
	}
	servedWithin := func(what string, d time.Duration) {
		t.Helper()
		Eventually(t, d, what, func() bool {
			st, _, err := guestGet()
			return err == nil && st == http.StatusOK
		})
	}
	ownerServed := func(what string) {
		t.Helper()
		if st, body, err := getStatus(opc, p, "/"); err != nil || st != http.StatusOK {
			t.Errorf("%s: the owner's own GET: %d %q %v", what, st, body, err)
		}
	}
	heldShown := func(want string) {
		t.Helper()
		Eventually(t, 45*time.Second, fmt.Sprintf("the share's held %q on both sides", want), func() bool {
			mine, _ := Find(as(t, w.owner).Shares(), s.ID)
			theirs, _ := Find(as(t, w.bob).Shared(), s.ID)
			return mine.Held == want && theirs.Held == want && mine.State == "active"
		})
	}

	// A second program beside the pinned one (SO_REUSEPORT).
	ws, err := pc.OpenWebSocket(p, "/ws", map[string]string{"origin": origin})
	if err != nil {
		t.Fatalf("bob's WebSocket: %v", err)
	}
	_ = ws.SendText("before")
	if msg, _, err := ws.Recv(10 * time.Second); err != nil || string(msg) != "before" {
		t.Fatalf("bob's WebSocket echo: %q %v", msg, err)
	}
	sh.start("pb", "/tmp/pinA", "co")
	heldWithin("a second program on the port", 10*time.Second, true)
	ownerServed("a second program on the port")
	select {
	case <-wsEnded(ws):
	case <-time.After(5 * time.Second):
		t.Errorf("bob's open WebSocket outlived the hold by 5 s")
	}
	if _, err := pc.OpenWebSocket(p, "/ws", map[string]string{"origin": origin}); !isReset(err, "unavailable") || !strings.Contains(err.Error(), wire.AppChangedText) {
		t.Errorf("a held guest's new WebSocket: %v, want the unavailable reset %q", err, wire.AppChangedText)
	}
	heldShown(wire.HeldListenerChanged)
	sh.stop("pb")
	servedWithin("bob served again once the second program left", 45*time.Second)
	heldShown("")

	sh.stop("pa")
	sh.start("pa", "/tmp/pinB", "")
	heldWithin("the program from another directory", 10*time.Second, false)
	ownerServed("the program from another directory")

	// Continue sharing needs a fresh sign-in; with one, it pins what serves now.
	if d := time.Until(w.ownerAuth.Add(65 * time.Second)); d > 0 {
		time.Sleep(d) // the e2e control plane's re-authentication window is 1 minute
	}
	if st, code, _ := as(t, w.owner).Repin(s.ID); st != http.StatusUnauthorized || code != "reauth_required" {
		t.Errorf("Continue sharing without a fresh sign-in: %d %s, want 401 reauth_required", st, code)
	}
	heldWithin("after a refused Continue sharing", 5*time.Second, false)
	w.stepUp(t)
	if st, code, got := as(t, w.owner).Repin(s.ID); st != http.StatusOK || got.Held != "" || got.State != "active" {
		t.Fatalf("Continue sharing: %d %s %+v", st, code, got)
	}
	servedWithin("bob served after Continue sharing", 10*time.Second)

	sh.stop("pa")
	sh.start("pa", "/tmp/pinB", "other")
	heldWithin("the program with other arguments", 10*time.Second, false)
	ownerServed("the program with other arguments")
	sh.stop("pa")
	sh.start("pa", "/tmp/pinB", "")
	servedWithin("bob served again by the program continued", 45*time.Second)

	sh.stop("pa")
	sd, tok := w.invite(t, w.a, p, "", 0)
	accept(t, w.dave, wire.InvitationRequest{Token: tok})
	w.stepUp(t)
	if st, code, _ := as(t, w.owner).Confirm(sd.ID, Terms(w.shown(t, sd.ID))); st != http.StatusServiceUnavailable || code != "unavailable" {
		t.Errorf("Give access with the app not running: %d %s, want 503 unavailable", st, code)
	}
	if got := w.shown(t, sd.ID); got.State != "accepted" {
		t.Errorf("after Give access with the app not running the share is %+v", got)
	}

	ghost := otherID(t, s.ID)
	begin := time.Now()
	if r, _, _ := osig.Operation(w.a, AppDelete(p)); r == nil || r.State != "succeeded" {
		t.Fatalf("app.delete: %+v", r)
	}
	deleted = true
	select {
	case <-pc.Dead():
		t.Logf("MEASURE: bob's connection closed %s after the app's deletion", time.Since(begin).Round(10*time.Millisecond))
	case <-time.After(revokedWithin):
		t.Errorf("bob's connection to a deleted app outlived its deletion by %s", revokedWithin)
	}
	var got, theirs wire.ShareView
	for deadline := time.Now().Add(15 * time.Second); ; time.Sleep(250 * time.Millisecond) {
		got, _ = Find(as(t, w.owner).Shares(), s.ID)
		theirs, _ = Find(as(t, w.bob).Shared(), s.ID)
		if got.State == "ended" && theirs.State == "ended" {
			t.Logf("MEASURE: the deleted app's share ended %s %s after the deletion", got.EndReason, time.Since(begin).Round(10*time.Millisecond))
			break
		}
		if time.Now().After(deadline) {
			t.Errorf("15 s after the app's deletion its share is, to the owner, %s %q, to bob %s %q, want ended",
				got.State, got.EndReason, theirs.State, theirs.EndReason)
			break
		}
	}
	uniform(t, "bob's connection to the deleted app", func(id string) (int, []byte) { return guestCall(t, w.bob, w.a, p, id) }, s.ID, ghost)
	// Machine a's engine is usually on its first run after enrollment (no
	// state.json), which is not state loss; old-engine checks machine b past its first run.
	t.Run("end reason on a first run", func(t *testing.T) {
		t.Logf("machine a's engine start %d", strings.Count(top.Log("a-engine.log"), "machine-engine.sh: "))
		if got.EndReason != "resource_gone" {
			t.Errorf("the deleted app's share ended %q, want resource_gone", got.EndReason)
		}
	})
}

func (w *appWorld) ending(t *testing.T) {
	w.needs(t, "use")
	c := guestOf(t, as(t, w.bob).Signal(), w.sx, ConnOpts{})
	ws, err := c.OpenWebSocket(w.x, "/ws", map[string]string{"origin": w.bobOrigin})
	if err != nil {
		t.Fatal(err)
	}
	_ = ws.SendText("open")
	if msg, _, err := ws.Recv(10 * time.Second); err != nil || string(msg) != "open" {
		t.Fatalf("bob's WebSocket echo: %q %v", msg, err)
	}
	sse, err := openSSE(c, w.x)
	if err != nil {
		t.Fatal(err)
	}
	ends := make(chan ended, 4)
	go func() {
		<-c.Dead()
		ends <- ended{"connection", time.Now()}
	}()
	go func() {
		<-wsEnded(ws)
		ends <- ended{"WebSocket", time.Now()}
	}()
	go func() {
		buf := make([]byte, 4096)
		for {
			if _, err := sse.Body.Read(buf); err != nil {
				ends <- ended{"event stream", time.Now()}
				return
			}
		}
	}()
	pr, pw := io.Pipe()
	var once sync.Once
	stopWriting := func() { once.Do(func() { _ = pw.Close() }) }
	defer stopWriting()
	go func() {
		g := NewGen(5)
		buf := make([]byte, 64<<10)
		for {
			g.Fill(buf)
			if _, err := pw.Write(buf); err != nil {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
	}()
	upStarted := make(chan struct{})
	go func() {
		close(upStarted)
		r, err := c.HTTP(w.x, "POST", "/upload?seed=5", map[string]string{"origin": w.bobOrigin, "content-type": "application/octet-stream"}, pr, 64<<20)
		if err == nil {
			ends <- ended{fmt.Sprintf("%s %d", answeredUpload, r.Status), time.Now()}
		} else {
			ends <- ended{fmt.Sprintf("upload (%v)", err), time.Now()}
		}
		_ = pr.CloseWithError(errors.New("done"))
	}()
	<-upStarted
	time.Sleep(time.Second) // the upload under way
	// A second connection, within his 2 now that limits is over.
	if st, b := guestCall(t, w.bob, w.a, w.x, w.sx.ID); st != http.StatusCreated {
		t.Fatalf("precondition: bob's guest connection request under his share: %d %s", st, b)
	}
	begin := time.Now()
	if st, code := as(t, w.owner).EndShare(w.sx.ID, "revoke"); st != http.StatusNoContent {
		t.Fatalf("stop sharing: %d %s", st, code)
	}
	var seen []string
	deadline := time.After(revokedWithin)
wait:
	for len(seen) < 4 {
		select {
		case e := <-ends:
			switch {
			case e.at.Before(begin):
				t.Errorf("bob's %s ended %s before Stop sharing, so it cannot show the end", e.what, begin.Sub(e.at).Round(10*time.Millisecond))
			case strings.HasPrefix(e.what, answeredUpload):
				t.Errorf("bob's upload was answered, not cut, at Stop sharing: %s", e.what)
			default:
				seen = append(seen, e.what)
				t.Logf("MEASURE: bob's %s ended %s after Stop sharing", e.what, e.at.Sub(begin).Round(10*time.Millisecond))
				continue
			}
			break wait
		case <-deadline:
			t.Errorf("%s after Stop sharing only these of bob's had ended: %q (want his connection, WebSocket, event stream and upload)", revokedWithin, seen)
			break wait
		}
	}
	stopWriting()
	uniform(t, "bob's connection after Stop sharing", func(id string) (int, []byte) { return guestCall(t, w.bob, w.a, w.x, id) }, w.sx.ID, otherID(t, w.sx.ID))
	if got, _ := Find(as(t, w.bob).Shared(), w.sx.ID); got.State != "revoked" {
		t.Errorf("bob's view after Stop sharing: %+v", got)
	}
	Eventually(t, 10*time.Second, "the owner's presence without bob on X", func() bool {
		_, p := as(t, w.owner).Presence(w.a, "")
		for _, x := range p.AttachedBy {
			if x.Resource == w.x && x.UserID == w.bob.UserID {
				return false
			}
		}
		return p.Online
	})
}

// old: lem-proto3, control versions 1 to 3.
func (w *appWorld) restartEngineB(t *testing.T, old bool) {
	t.Helper()
	flag := filepath.Join(top.Logs, "b-engine-proto3")
	if old {
		if err := os.WriteFile(flag, []byte("TestSharingApps\n"), 0o666); err != nil {
			t.Fatal(err)
		}
	} else if err := os.Remove(flag); err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	from := len(top.Log("b-engine.log"))
	top.Ask(t, "restart b-engine", 2*time.Minute)
	want := "lem (control versions 1 to 4)"
	if old {
		want = "lem-proto3 (control versions 1 to 3)"
	}
	Eventually(t, 2*time.Minute, "machine b's engine ("+want+") to send its first snapshot", func() bool {
		s := top.Log("b-engine.log")[from:]
		i := strings.Index(s, want)
		return i >= 0 && strings.Contains(s[i:], "inventory: snapshot seq")
	})
	Eventually(t, time.Minute, "machine b online", func() bool {
		for _, m := range as(t, w.owner).Machines() {
			if m.MachineID == w.b {
				return m.Online
			}
		}
		return false
	})
}

func (w *appWorld) oldEngine(t *testing.T) {
	osig := as(t, w.owner).Signal()
	app := publishPort(t, osig, w.b, appPort)
	defer func() {
		// Machine b may have reconnected since: a socket of its own.
		sig, _, err := as(t, w.owner).DialSignal(nil)
		if err == nil {
			defer sig.Close()
			sig.Operation(w.b, AppDelete(app))
		}
	}()
	s := w.shareWith(t, w.bob, w.b, app, 0)
	bsig := as(t, w.bob).Signal()
	c := guestOf(t, bsig, s, ConnOpts{})
	if st, _, err := getStatus(c, app, "/"); err != nil || st != http.StatusOK {
		t.Fatalf("precondition: bob's GET of machine b's app on version 4: %d %v", st, err)
	}
	c.Close()
	sd, tok := w.invite(t, w.b, app, "", 0)
	accept(t, w.dave, wire.InvitationRequest{Token: tok})
	defer func() {
		_, _ = as(t, w.owner).EndShare(sd.ID, "revoke")
		_, _ = as(t, w.owner).EndShare(s.ID, "revoke")
	}()

	w.restartEngineB(t, true)
	restored := false
	defer func() {
		if !restored {
			w.restartEngineB(t, false)
		}
	}()
	Eventually(t, time.Minute, "bob's app share on machine b ended lost_on_machine", func() bool {
		got, _ := Find(as(t, w.owner).Shares(), s.ID)
		return got.State != "active"
	})
	if got := w.shown(t, s.ID); got.State != "ended" || got.EndReason != "lost_on_machine" {
		t.Errorf("an active app share on an engine session below 4: %s %s, want ended lost_on_machine", got.State, got.EndReason)
	}
	uniform(t, "bob's connection to machine b's app on an engine session below 4", func(id string) (int, []byte) {
		return guestCall(t, w.bob, w.b, app, id)
	}, s.ID, otherID(t, s.ID))
	w.stepUp(t)
	if st, code, _ := as(t, w.owner).Confirm(sd.ID, Terms(w.shown(t, sd.ID))); st != http.StatusConflict || code != "engine_outdated" {
		t.Errorf("Give access to an app on an engine session below 4: %d %s, want 409 engine_outdated", st, code)
	}
	if got := w.shown(t, sd.ID); got.State != "accepted" {
		t.Errorf("after engine_outdated the share is %+v, want accepted", got)
	}

	w.restartEngineB(t, false)
	restored = true
	w.stepUp(t)
	var act wire.ShareView
	Eventually(t, time.Minute, "Give access on version 4 again", func() bool {
		st, _, got := as(t, w.owner).Confirm(sd.ID, Terms(w.shown(t, sd.ID)))
		act = got
		return st == http.StatusOK
	})
	given := time.Now()
	dc := guestOf(t, as(t, w.dave).Signal(), act, ConnOpts{})
	defer dc.Close()
	if st, _, err := getStatus(dc, app, "/"); err != nil || st != http.StatusOK {
		t.Errorf("dave's GET of machine b's app back on version 4: %d %v", st, err)
	}

	// The control plane leaves a share granted within its reconcile grace (10 s)
	// alone, so the app is deleted after it.
	time.Sleep(time.Until(given.Add(11 * time.Second)))
	sig, _, err := as(t, w.owner).DialSignal(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer sig.Close()
	begin := time.Now()
	if r, _, _ := sig.Operation(w.b, AppDelete(app)); r == nil || r.State != "succeeded" {
		t.Fatalf("app.delete on machine b: %+v", r)
	}
	select {
	case <-dc.Dead():
	case <-time.After(revokedWithin):
		t.Errorf("dave's connection to a deleted app outlived its deletion by %s", revokedWithin)
	}
	var got, theirs wire.ShareView
	for deadline := time.Now().Add(15 * time.Second); ; time.Sleep(250 * time.Millisecond) {
		got, _ = Find(as(t, w.owner).Shares(), act.ID)
		theirs, _ = Find(as(t, w.dave).Shared(), act.ID)
		if got.State == "ended" && got.EndReason == "resource_gone" && theirs.State == "ended" && theirs.EndReason == "resource_gone" {
			t.Logf("MEASURE: the deleted app's share ended resource_gone %s after the deletion", time.Since(begin).Round(10*time.Millisecond))
			break
		}
		if time.Now().After(deadline) {
			t.Errorf("15 s after machine b's app was deleted its share is, to the owner, %s %q, to dave %s %q, want ended resource_gone",
				got.State, got.EndReason, theirs.State, theirs.EndReason)
			break
		}
	}
}

func (w *appWorld) expiryEnd(t *testing.T) {
	w.needs(t, "expiry-start")
	select {
	case e := <-w.exp.ended:
		t.Fatalf("bob's %s on X2 ended %s before its not_after", e.what, w.exp.notAfter.Sub(e.at))
	default:
	}
	t.Logf("MEASURE: expiry-end began %s before not_after (slack %s before not_after - 15 s)",
		time.Until(w.exp.notAfter).Round(time.Second), time.Until(w.exp.notAfter.Add(-15*time.Second)).Round(time.Second))
	if d := time.Until(w.exp.notAfter.Add(-15 * time.Second)); d > 0 {
		t.Logf("waiting %s for the expiry", d.Round(time.Second))
		time.Sleep(d)
	}
	top.Ask(t, "stop control", 2*time.Minute)
	stopped := time.Now()
	t.Logf("MEASURE: the control plane stopped %s before not_after", w.exp.notAfter.Sub(stopped).Round(100*time.Millisecond))
	defer func() {
		top.Ask(t, "start control", 2*time.Minute)
		sw := &shareWorld{owner: w.owner}
		for _, m := range world.machines {
			sw.online(t, m, true)
		}
	}()
	if stopped.After(w.exp.notAfter.Add(-2 * time.Second)) {
		t.Fatalf("precondition: the control plane stopped %s after not_after - 2 s", stopped.Sub(w.exp.notAfter.Add(-2*time.Second)))
	}
	timeout := time.After(time.Until(w.exp.notAfter.Add(20 * time.Second)))
	for n := 0; n < 3; n++ {
		select {
		case e := <-w.exp.ended:
			off := e.at.Sub(w.exp.notAfter)
			t.Logf("MEASURE: bob's %s on X2 ended %+.1f s from not_after, the control plane stopped", e.what, off.Seconds())
			if off < -1500*time.Millisecond || off > 5*time.Second {
				t.Errorf("bob's %s on X2 ended %+.1f s from its grant's not_after", e.what, off.Seconds())
			}
		case <-timeout:
			t.Errorf("bob's streams on X2 outlived their grant's not_after by 20 s with the control plane down (%d of 3 ended)", n)
			return
		}
	}
}

func (w *appWorld) expired(t *testing.T) {
	w.needs(t, "expiry-end")
	id := w.exp.share.ID
	Eventually(t, 30*time.Second, "the share of X2 expired on both sides", func() bool {
		mine, _ := Find(as(t, w.owner).Shares(), id)
		theirs, _ := Find(as(t, w.bob).Shared(), id)
		return mine.State == "expired" && theirs.State == "expired"
	})
	uniform(t, "bob's connection to X2 after the expiry", func(sid string) (int, []byte) { return guestCall(t, w.bob, w.a, w.x2, sid) }, id, otherID(t, id))
}
