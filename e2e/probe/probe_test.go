// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build e2e

package probe

// The tests run in file order: the first ones (sign-in, enrollment) set up
// the rest.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var (
	top = FromEnv()

	setupOnce sync.Once
	world     struct {
		alice     *Browser
		aliceID   string
		machines  map[string]string
		enrollErr string
		linkErr   string
	}
)

const (
	alice = "alice"
	bob   = "bob"
	// Machine a's test app also listens on 8081, a service no page may choose.
	appPort  = 8080
	sidePort = 8081
)

func setup(t *testing.T) {
	t.Helper()
	setupOnce.Do(func() {
		world.machines = map[string]string{}
		b := NewBrowser(t, top)
		b.Login(alice)
		_, me := b.Me()
		world.alice, world.aliceID = b, me.User.ID
		// A rerun on a topology kept up: the machines are enrolled already.
		if ms := b.Machines(); len(ms) == len(machineNames()) {
			for _, m := range ms {
				world.machines[strings.TrimPrefix(m.Alias, "machine-")] = m.MachineID
			}
			return
		}
		b.StepUp()
		for _, name := range machineNames() {
			m := struct{ name, alias string }{name, "machine-" + name}
			code, fp := top.EnrollCode(t, m.name+"-enroll.log")
			var lk wire.EnrollmentLookupResponse
			if st, c := b.API(http.MethodPost, "/v1/enrollments/lookup", &wire.EnrollmentLookupRequest{UserCode: code}, "enrollment.lookup.response", &lk); st != http.StatusOK {
				world.enrollErr = fmt.Sprintf("lookup %s: %d %s", m.name, st, c)
				return
			}
			host := strings.TrimSpace(strings.TrimPrefix(top.Log(m.name+"-hostname"), "machine hostname:"))
			if host == "" || lk.Hints.Hostname != host || lk.KeyFingerprint != fp {
				world.enrollErr = fmt.Sprintf("machine %s: lookup shows %q %q, the machine is %q and printed %q", m.name, lk.Hints.Hostname, lk.KeyFingerprint, host, fp)
				return
			}
			if st, c := b.API(http.MethodPost, "/v1/enrollments/approve", &wire.EnrollmentApproveRequest{
				UserCode: code, EnrollmentID: lk.EnrollmentID, TenantID: me.Tenant.ID, Alias: m.alias,
			}, "", nil); st != http.StatusNoContent {
				world.enrollErr = fmt.Sprintf("approve %s: %d %s", m.name, st, c)
				return
			}
		}
		Eventually(t, time.Minute, "machine a to show the approver", func() bool {
			s := top.Log("a-enroll.log")
			return strings.Contains(s, "Approved by an account of "+top.IdP) && strings.Contains(s, "alice@lem.test (verified)") &&
				strings.Contains(s, "Type yes")
		})
		top.Answer(t, "a-enroll.answer", "yes")
		Eventually(t, 2*time.Minute, "the machines enrolled and online", func() bool {
			ms := b.Machines()
			online := 0
			for _, m := range ms {
				if m.Online && m.Status == "active" {
					online++
				}
				switch m.Alias {
				case "machine-a":
					world.machines["a"] = m.MachineID
				case "machine-b":
					world.machines["b"] = m.MachineID
				case "machine-c":
					world.machines["c"] = m.MachineID
				}
			}
			return online == len(machineNames()) && len(world.machines) == len(machineNames())
		})
	})
	if world.enrollErr != "" {
		t.Fatal(world.enrollErr)
	}
	if world.alice == nil || len(world.machines) != len(machineNames()) {
		t.Fatal("setup did not complete")
	}
	linkOnce.Do(func() { world.linkErr = linkMachines(t) })
	if world.linkErr != "" {
		t.Fatal(world.linkErr)
	}
}

var linkOnce sync.Once

// A machine admits only browsers a person approved at its terminal: the machines the enroll
// phase linked to alice's browser of the run are in its pins file; any other is linked here, as
// in a lane without that phase. The bundle's world has no harness to run lem approve, and its
// tests open no connection.
func linkMachines(t *testing.T) string {
	if os.Getenv("LEM_E2E_BUNDLE") != "" {
		return ""
	}
	rows, err := top.LoadPins()
	if err != nil {
		return err.Error()
	}
	b := aliceFor(t)
	linked := false
	for _, name := range machineNames() {
		if Pinned(world.machines[name]) {
			continue
		}
		row, err := b.LinkMachine(name)
		if err != nil {
			return fmt.Sprintf("linking machine %s: %v", name, err)
		}
		rows, linked = append(rows, row), true
	}
	// Written only when this process linked one: the enroll phase's file belongs to the browser
	// suite's user, which the sticky log volume keeps this one from replacing.
	if !linked {
		return ""
	}
	if err := top.SavePins(rows); err != nil {
		return err.Error()
	}
	return ""
}

// The bundle's world (deploy/test/world.yaml) has no machine c.
func machineNames() []string {
	if os.Getenv("LEM_E2E_BUNDLE") != "" {
		return []string{"a", "b"}
	}
	return []string{"a", "b", "c"}
}

func aliceFor(t *testing.T) *Browser {
	c := *world.alice
	c.T = t
	return &c
}

func TestSignIn(t *testing.T) {
	b := NewBrowser(t, top)
	if st, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("signed out /v1/me: %d", st)
	}
	b.Login(alice)
	st, me := b.Me()
	if st != http.StatusOK || me.User.Email != "alice@lem.test" || me.CPOrigin != top.CP {
		t.Fatalf("/v1/me: %d %+v", st, me)
	}
	// The harness's names are under unlisted TLDs, so a site is a name's last
	// two labels.
	site := func(h string) string {
		l := strings.Split(h, ".")
		return strings.Join(l[max(0, len(l)-2):], ".")
	}
	want := me.Sharing && site(strings.TrimPrefix(top.CP, "https://")) != site(top.Suffix)
	if me.AppSharing != want {
		t.Fatalf("/v1/me app_sharing %v with sharing %v, dashboard %s, frames under %s: want %v",
			me.AppSharing, me.Sharing, top.CP, top.Suffix, want)
	}
}

func TestEnrollmentAndMachinesOnline(t *testing.T) {
	setup(t)
	ms := aliceFor(t).Machines()
	if len(ms) != len(machineNames()) {
		t.Fatalf("machines: %+v", ms)
	}
	for _, name := range machineNames()[1:] {
		if s := top.Log(name + "-enroll.log"); strings.Contains(s, "Type yes") || !strings.Contains(s, "Enrolled as machine") {
			t.Fatalf("machine %s's enrollment:\n%s", name, s)
		}
	}
	for _, name := range machineNames() {
		Eventually(t, time.Minute, "machine "+name+"'s first inventory", func() bool {
			st, _ := aliceFor(t).Resources(world.machines[name])
			return st == http.StatusOK
		})
	}
}

func createTerminal(t *testing.T, sig *Signal, machine, label string) string {
	t.Helper()
	r, st, code := sig.Operation(machine, TerminalCreate(machine, label))
	if r == nil || r.State != "succeeded" || r.Target == nil || r.Target.Kind != "terminal" {
		var why any
		if r != nil && r.Error != nil {
			why = *r.Error
		}
		t.Fatalf("terminal.create: %+v, error %+v (%d %s)", r, why, st, code)
	}
	listed(t, sig.b, machine, r.Target.ID)
	return r.Target.ID
}

// The CP mints permits only for resources it has seen.
func listed(t *testing.T, b *Browser, machine, id string) {
	t.Helper()
	Eventually(t, 30*time.Second, id+" in the inventory", func() bool {
		_, rl := b.Resources(machine)
		for _, it := range rl.Resources {
			if it.Ref.ID == id {
				return true
			}
		}
		return false
	})
}

func connect(t *testing.T, sig *Signal, machine, resource, transport string) *Conn {
	t.Helper()
	c, err := sig.Connect(machine, resource, ConnOpts{Transport: transport})
	if err != nil {
		t.Fatalf("connect to %s (%s): %v", resource, transport, err)
	}
	path, err := c.Path()
	if err != nil {
		t.Fatal(err)
	}
	want := "direct"
	if transport == "relay" {
		want = "relay"
	}
	if path != want {
		t.Fatalf("selected path %s with transport %s", path, transport)
	}
	return c
}

func TestTerminals(t *testing.T) {
	setup(t)
	sig := aliceFor(t).Signal()
	for _, transport := range []string{"auto", "relay"} {
		for _, name := range []string{"a", "b"} {
			t.Run(name+"/"+transport, func(t *testing.T) {
				m := world.machines[name]
				id := createTerminal(t, sig, m, "probe-"+transport)
				c := connect(t, sig, m, id, transport)
				term, err := c.OpenTerminal(id, 80, 24)
				if err != nil {
					t.Fatal(err)
				}
				mark := "lem" + strconv.FormatInt(time.Now().UnixNano(), 36)
				if err := term.Type("export MARK=" + mark + "; echo got-$MARK\r"); err != nil {
					t.Fatal(err)
				}
				if out, err := term.Expect("got-"+mark, 20*time.Second); err != nil {
					t.Fatalf("%v\n%q", err, out)
				}
				if err := term.Resize(132, 50); err != nil {
					t.Fatal(err)
				}
				// SIGWINCH reaches the pane later than typed input reaches the server, so
				// an stty size typed at once may still print 24 80: ask again.
				deadline := time.Now().Add(20 * time.Second)
				for {
					_ = term.Type("stty size\r")
					out, err := term.Expect("50 132", time.Second)
					if err == nil {
						break
					}
					if time.Now().After(deadline) {
						t.Fatalf("resize: %v\n%q", err, out)
					}
				}
				c.Close()
				c2 := connect(t, sig, m, id, transport)
				term2, err := c2.OpenTerminal(id, 80, 24)
				if err != nil {
					t.Fatal(err)
				}
				_ = term2.Type("echo again-$MARK\r")
				if out, err := term2.Expect("again-"+mark, 20*time.Second); err != nil {
					t.Fatalf("reattach: %v\n%q", err, out)
				}
				c2.Close()
			})
		}
	}
}

func TestTerminalSurvivesEngineRestart(t *testing.T) {
	setup(t)
	sig := aliceFor(t).Signal()
	m := world.machines["a"]
	id := createTerminal(t, sig, m, "restart")
	c := connect(t, sig, m, id, "auto")
	term, err := c.OpenTerminal(id, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	_ = term.Type("export SURVIVOR=$$; echo pid-$SURVIVOR\r")
	// The echoed command line also shows "pid-", and an output frame may end
	// inside the number: digits, then a non-digit.
	pidRe := regexp.MustCompile(`pid-([0-9]+)[^0-9]`)
	out, err := term.Until("pid-<digits>", 20*time.Second, pidRe.MatchString)
	if err != nil {
		t.Fatal(err)
	}
	pid := pidRe.FindStringSubmatch(out)[1]
	top.Ask(t, "restart a-engine", 2*time.Minute)
	select {
	case <-c.Dead():
	case <-time.After(30 * time.Second):
		t.Fatal("the connection outlived the engine process")
	}
	Eventually(t, 2*time.Minute, "machine a back online", func() bool {
		for _, x := range aliceFor(t).Machines() {
			if x.MachineID == m && x.Online {
				return true
			}
		}
		return false
	})
	c2 := connect(t, sig, m, id, "auto")
	term2, err := c2.OpenTerminal(id, 80, 24)
	if err != nil {
		t.Fatalf("reattach after the restart: %v", err)
	}
	_ = term2.Type("echo same-$SURVIVOR\r")
	sameRe := regexp.MustCompile(`same-` + pid + `[^0-9]`)
	if o, err := term2.Until("same-"+pid, 20*time.Second, sameRe.MatchString); err != nil {
		t.Fatalf("not the same shell after the engine restarted: %v\n%q", err, o)
	}
}

func TestControlChannelBlipKeepsTheTerminal(t *testing.T) {
	setup(t)
	sig := aliceFor(t).Signal()
	m := world.machines["b"]
	id := createTerminal(t, sig, m, "blip")
	c := connect(t, sig, m, id, "auto")
	term, err := c.OpenTerminal(id, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	top.Ask(t, "restart edge-engine", 2*time.Minute)
	// The restart drops every machine's control channel: wait for all of them,
	// or the next test finds its machine offline.
	Eventually(t, 2*time.Minute, "every machine online again", func() bool {
		online := map[string]bool{}
		for _, x := range aliceFor(t).Machines() {
			online[x.MachineID] = x.Online
		}
		for _, id := range world.machines {
			if !online[id] {
				return false
			}
		}
		return true
	})
	_ = term.Type("echo after-blip\r")
	if o, err := term.Expect("after-blip", 20*time.Second); err != nil {
		t.Fatalf("the blip dropped the live terminal: %v\n%q", err, o)
	}
	select {
	case <-c.HostClosed():
		t.Fatalf("the host closed the connection: %s", c.Reason())
	default:
	}
	c.Close()
}

func ownOrigin(t *testing.T, machine, app string) string {
	host, err := protocol.OriginHost(top.CP, world.aliceID, machine, app, top.Suffix)
	if err != nil {
		t.Fatal(err)
	}
	return "https://" + host
}

// The last character becomes the next Crockford base32 one: replacing it
// with a fixed character is a no-op for 1 ID in 32.
func otherID(t *testing.T, id string) string {
	t.Helper()
	const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
	i := strings.IndexByte(crockford, id[len(id)-1])
	if i < 0 {
		t.Fatalf("precondition: %q does not end in Crockford base32", id)
	}
	other := id[:len(id)-1] + string(crockford[(i+1)%len(crockford)])
	if other == id {
		t.Fatalf("precondition: %q unchanged", id)
	}
	return other
}

func publish(t *testing.T, sig *Signal, machine string) string {
	t.Helper()
	return publishPort(t, sig, machine, appPort)
}

// A name of its own: the engine refuses a second app of one name (name_taken).
func publishPort(t *testing.T, sig *Signal, machine string, port int) string {
	t.Helper()
	r, st, code := sig.Operation(machine, AppCreate(machine, "testapp-"+ULID()[20:], port))
	if r == nil || r.State != "succeeded" || r.Target == nil || r.Target.Kind != "app" {
		t.Fatalf("app.create: %+v (%d %s)", r, st, code)
	}
	listed(t, sig.b, machine, r.Target.ID)
	return r.Target.ID
}

func TestApp(t *testing.T) {
	setup(t)
	sig := aliceFor(t).Signal()
	m := world.machines["a"]
	app := publish(t, sig, m)
	origin := ownOrigin(t, m, app)
	for _, transport := range []string{"auto", "relay"} {
		t.Run(transport, func(t *testing.T) {
			c := connect(t, sig, m, app, transport)
			r, body, err := c.Get(app, "/", nil)
			if err != nil || r.Status != 200 || !bytes.Contains(body, []byte("lem e2e testapp")) {
				t.Fatalf("GET /: %v %+v %q", err, r, body)
			}
			lr, err := c.HTTP(app, "POST", "/login", map[string]string{"origin": origin}, strings.NewReader("x"), 1)
			if err != nil || lr.Status != 200 {
				t.Fatalf("login: %v %+v", err, lr)
			}
			_, _ = lr.ReadAll()
			jar := ""
			for _, c := range lr.SetCookies() {
				if strings.HasPrefix(c, "session=") {
					jar = strings.SplitN(c, ";", 2)[0]
				}
			}
			if jar == "" {
				t.Fatalf("Set-Cookie: %q", lr.SetCookies())
			}
			c.Close()
			c = connect(t, sig, m, app, transport)
			defer c.Close()
			_, body, err = c.Get(app, "/me", map[string]string{"cookie": jar})
			if err != nil || !bytes.Contains(body, []byte(`"auth":true`)) {
				t.Fatalf("after the reload: %v %q", err, body)
			}
			ws, err := c.OpenWebSocket(app, "/ws", map[string]string{"origin": origin, "cookie": jar})
			if err != nil {
				t.Fatal(err)
			}
			_ = ws.SendText("hello over " + transport)
			if msg, closed, err := ws.Recv(10 * time.Second); err != nil || closed || string(msg) != "hello over "+transport {
				t.Fatalf("websocket echo: %q %v %v", msg, closed, err)
			}
			_ = ws.Close()
			testSSE(t, c, app)
			testBulk(t, c, app, origin)
		})
	}
	r, _, _ := sig.Operation(m, AppDelete(app))
	if r == nil || r.State != "succeeded" {
		t.Fatalf("app.delete: %+v", r)
	}
	// The inventory snapshot follows within the engine's 1 s debounce.
	Eventually(t, 15*time.Second, "the deleted app gone from the inventory", func() bool {
		_, rl := aliceFor(t).Resources(m)
		for _, it := range rl.Resources {
			if it.Ref.ID == app {
				return false
			}
		}
		return true
	})
	if st, code, _ := aliceFor(t).CreateConnection(m, app, "auto", protocol.Fingerprint{1}); st != http.StatusNotFound || code != "not_found" {
		t.Fatalf("connection to a deleted app: %d %s", st, code)
	}
}

func testSSE(t *testing.T, c *Conn, app string) {
	t.Helper()
	r, err := c.HTTP(app, "GET", "/sse", map[string]string{"accept": "text/event-stream"}, nil, 0)
	if err != nil || r.Status != 200 {
		t.Fatalf("SSE: %v %+v", err, r)
	}
	start := time.Now()
	buf := make([]byte, 4096)
	var got strings.Builder
	for time.Since(start) < 65*time.Second {
		n, err := r.Body.Read(buf)
		if err != nil {
			t.Fatalf("SSE ended after %s: %v", time.Since(start), err)
		}
		got.Write(buf[:n])
	}
	if !strings.Contains(got.String(), "tick 60") {
		t.Fatalf("SSE past 60 s: %q", got.String()[max(0, got.Len()-200):])
	}
	r.st.c.SendRaw(0, 1, mustJSON(map[string]any{"type": "stream_reset", "stream_id": r.st.ID, "code": "cancel", "message": "done"}))
}

// Through the relay (about 0.5 MB/s) 10 MB unless E2E_FULL=1.
func testBulk(t *testing.T, c *Conn, app, origin string) {
	t.Helper()
	path, _ := c.Path()
	mb := 100
	if path == "relay" && os.Getenv("E2E_FULL") != "1" {
		mb = 10
	}
	n := int64(mb << 20)
	rate := func(what string, start time.Time) {
		d := time.Since(start)
		t.Logf("MEASURE: %d MB %s over the %s path in %s (%.2f MB/s)", mb, what, path, d.Round(100*time.Millisecond), float64(n)/1e6/d.Seconds())
	}
	start := time.Now()
	ur, err := c.HTTP(app, "POST", "/upload?seed=7", map[string]string{"origin": origin, "content-type": "application/octet-stream"},
		NewGenReader(7, n), n)
	if err != nil || ur.Status != 200 {
		t.Fatalf("upload: %v %+v", err, ur)
	}
	body, _ := ur.ReadAll()
	var up struct {
		Bytes    int64  `json:"bytes"`
		FirstBad int64  `json:"first_bad"`
		SHA256   string `json:"sha256"`
	}
	if json.Unmarshal(body, &up) != nil || up.Bytes != n || up.FirstBad != -1 {
		t.Fatalf("upload arrived as %s", body)
	}
	rate("up", start)
	start = time.Now()
	dr, err := c.HTTP(app, "GET", fmt.Sprintf("/download?mb=%d&seed=9", mb), nil, nil, 0)
	if err != nil || dr.Status != 200 {
		t.Fatalf("download: %v %+v", err, dr)
	}
	h, want := sha256.New(), sha256.New()
	got, err := io.Copy(h, dr.Body)
	if err != nil || got != n {
		t.Fatalf("download: %d bytes, %v", got, err)
	}
	rate("down", start)
	_, _ = io.Copy(want, NewGenReader(9, n))
	if hex.EncodeToString(h.Sum(nil)) != hex.EncodeToString(want.Sum(nil)) {
		t.Fatalf("the %d MB download is not byte-exact", mb)
	}
}

func mustJSON(v any) []byte { b, _ := json.Marshal(v); return b }

func TestForeignOriginIsRefusedByTheEngine(t *testing.T) {
	setup(t)
	sig := aliceFor(t).Signal()
	m := world.machines["b"]
	app := publish(t, sig, m)
	other := publish(t, sig, m)
	defer sig.Operation(m, AppDelete(app))
	defer sig.Operation(m, AppDelete(other))
	c := connect(t, sig, m, app, "auto")
	defer c.Close()
	marker := "/post-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	for _, o := range []string{"https://evil.test", "null", ownOrigin(t, m, other), ownOrigin(t, m, app) + ".evil.test"} {
		r, err := c.HTTP(app, "POST", marker, map[string]string{"origin": o}, strings.NewReader("x"), 1)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = r.ReadAll()
		if r.Status != http.StatusForbidden {
			t.Fatalf("a POST with Origin %q got %d", o, r.Status)
		}
		if _, err := c.OpenWebSocket(app, "/ws", map[string]string{"origin": o}); err == nil {
			t.Fatalf("a WebSocket upgrade with Origin %q was accepted", o)
		} else if re, ok := err.(*ResetError); !ok || re.Code != "permission_denied" {
			t.Fatalf("websocket with Origin %q: %v", o, err)
		}
	}
	r, err := c.HTTP(app, "POST", marker, map[string]string{"origin": ownOrigin(t, m, app)}, strings.NewReader("x"), 1)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = r.ReadAll()
	_, body, err := c.Get(app, "/_seen", nil)
	if err != nil {
		t.Fatal(err)
	}
	var seen []struct{ Method, Path, Origin string }
	_ = json.Unmarshal(body, &seen)
	n := 0
	for _, s := range seen {
		if s.Path == marker {
			n++
			if s.Origin != "http://127.0.0.1:8080" {
				t.Fatalf("the app saw Origin %q; the engine must rewrite its own origin to the upstream's", s.Origin)
			}
		}
	}
	if n != 1 {
		t.Fatalf("%d requests reached the app, want only the own-origin one", n)
	}
}

// Machine a's test app also listens on 127.0.0.1:8081, and the engines'
// resolver names it upstream.test; /whoami must always report 8080.
func TestProxyTargetCannotBeChosen(t *testing.T) {
	setup(t)
	sig := aliceFor(t).Signal()
	m := world.machines["a"]
	app := publish(t, sig, m)
	other := publish(t, sig, m)
	side := publishPort(t, sig, m, sidePort)
	defer sig.Operation(m, AppDelete(app))
	defer sig.Operation(m, AppDelete(other))
	defer sig.Operation(m, AppDelete(side))
	// The other listener answers, so a bypass would reach it rather than fail
	// to connect.
	cs := connect(t, sig, m, side, "auto")
	if _, body, err := cs.Get(side, "/whoami", nil); err != nil || !bytes.Contains(body, []byte(`"port":"8081"`)) {
		t.Fatalf("precondition: the 8081 listener did not answer: %s %v", body, err)
	}
	cs.Close()
	c := connect(t, sig, m, app, "auto")
	defer c.Close()
	targets := []string{"127.0.0.1:8081", "localhost:8081", "[::1]:8081", "upstream.test:8081"}
	var paths []string
	for _, h := range targets {
		paths = append(paths, "/"+h+"/whoami", h+"/whoami", "//"+h+"/whoami", "http://"+h+"/whoami", "/http://"+h+"/whoami",
			"/https://"+h+"/whoami", "/%2F%2F"+h+"/whoami", "@"+h+"/whoami")
	}
	for _, p := range paths {
		r, err := c.HTTP(app, "GET", p, nil, nil, 0)
		if err != nil {
			continue // refused before the upstream: fine
		}
		b, _ := r.ReadAll()
		if bytes.Contains(b, []byte(`"port":"8081"`)) {
			t.Errorf("path %q reached the 8081 listener: %d %s", p, r.Status, b)
		}
	}
	for _, h := range append(targets, "evil.test") {
		_, body, err := c.Get(app, "/whoami", map[string]string{"host": h, "x-forwarded-host": h, "x-forwarded-port": "8081", "forwarded": "host=" + h})
		if err != nil || bytes.Contains(body, []byte(`"port":"8081"`)) || !bytes.Contains(body, []byte(`"host":"127.0.0.1:8080"`)) {
			t.Errorf("Host %s: the request reached another listener or the upstream saw another Host: %s %v", h, body, err)
		}
	}
	st := c.Open(map[string]any{"type": "http", "resource": other, "method": "GET", "pathname": "/"}, true)
	if _, err := st.Next(10 * time.Second); err == nil {
		t.Fatal("a SYN for another app was served under this permit")
	} else if re, ok := err.(*ResetError); !ok || re.Code != "not_found" || re.Message != "not found" {
		t.Fatalf("another app: %v", err)
	}
}

// The relay residual (it may relay its own connection outside while open)
// is stated, not tested away.
func TestPeerConnectionReachesOnlyItsOwnApp(t *testing.T) {
	setup(t)
	sig := aliceFor(t).Signal()
	m := world.machines["a"]
	app := publish(t, sig, m)
	defer sig.Operation(m, AppDelete(app))
	trm := createTerminal(t, sig, m, "victim")
	trmB := createTerminal(t, sig, world.machines["b"], "victim-b")
	c := connect(t, sig, m, app, "auto")
	defer c.Close()
	if _, body, err := c.Get(app, "/whoami", nil); err != nil || !bytes.Contains(body, []byte("8080")) {
		t.Fatalf("own app: %v %s", err, body)
	}
	var first string
	for _, syn := range []string{
		`{"type":"terminal","resource":"` + trm + `","mode":"control","cols":80,"rows":24}`,
		`{"type":"terminal","resource":"` + trmB + `","mode":"control","cols":80,"rows":24}`,
		`{"type":"shell","pty":true}`,
		`{"type":"tcp","host":"127.0.0.1","port":22}`,
		`{"type":"file","op":"get","path":"/etc/passwd"}`,
		`{"resource":"` + app + `","method":"GET","pathname":"/"}`,
		`{"type":"http","resource":"` + otherID(t, app) + `","method":"GET","pathname":"/"}`,
	} {
		st := c.Open(syn, true)
		_, err := st.Next(10 * time.Second)
		re, ok := err.(*ResetError)
		if !ok || re.Code != "not_found" || re.Message != "not found" {
			t.Fatalf("%s under an app permit: %v", syn, err)
		}
		norm := fmt.Sprintf("%s|%s", re.Code, re.Message)
		if first == "" {
			first = norm
		} else if norm != first {
			t.Fatalf("refusals differ: %s vs %s", norm, first)
		}
	}
}

func TestSecondAccountGetsUniformNotFound(t *testing.T) {
	setup(t)
	b := NewBrowser(t, top)
	b.Login(bob)
	if ms := b.Machines(); len(ms) != 0 {
		t.Fatalf("bob sees %+v", ms)
	}
	m := world.machines["a"]
	ghost := "m_" + strings.Repeat("0", len(m)-2)
	if ghost == m {
		t.Fatal("precondition: the ghost machine is machine a")
	}
	cmp := func(what string, a, b func(string) (int, []byte)) {
		sa, ba := a(m)
		sg, bg := b(ghost)
		if sa != http.StatusNotFound || sa != sg || !bytes.Equal(ba, bg) {
			t.Fatalf("%s: alice's machine %d %s, a nonexistent one %d %s", what, sa, ba, sg, bg)
		}
	}
	res := func(id string) (int, []byte) {
		resp, body := b.Raw(http.MethodGet, top.CP+"/v1/machines/"+id+"/resources", nil, http.Header{"Sec-Fetch-Site": {"same-origin"}})
		return resp.StatusCode, body
	}
	cmp("resources", res, res)
	conn := func(id string) (int, []byte) {
		body, _ := wire.Encode(wire.ChanHTTP, &wire.ConnectionCreateRequest{UserID: b.UserID, MachineID: id, Resource: "trm_01J0000000000000000000000A",
			FPB: protocol.Fingerprint{1}.X5tS256(), Transport: "auto"})
		return b.APIRaw(http.MethodPost, "/v1/connections", body)
	}
	cmp("connections", conn, conn)
	op := func(id string) (int, []byte) {
		doc, _ := wire.Encode(wire.ChanOperation, TerminalCreate(id, "x"))
		body, _ := wire.Encode(wire.ChanHTTP, &wire.OperationCreateRequest{MachineID: id, Request: protocol.EncodeBase64URL(doc)})
		return b.APIRaw(http.MethodPost, "/v1/operations", body)
	}
	cmp("operations", op, op)
	before := ""
	for _, x := range world.alice.Machines() {
		if x.MachineID == m {
			before = x.Alias
		}
	}
	rename := func(id string) (int, []byte) {
		body, _ := wire.Encode(wire.ChanHTTP, &wire.MachineRenameRequest{Alias: "pwned"})
		return b.APIRaw(http.MethodPost, "/v1/machines/"+id+"/rename", body)
	}
	cmp("machine rename", rename, rename)
	renameOp := func(id string) (int, []byte) {
		doc, _ := wire.Encode(wire.ChanOperation, TerminalRename("trm_01J0000000000000000000000A", "pwned"))
		body, _ := wire.Encode(wire.ChanHTTP, &wire.OperationCreateRequest{MachineID: id, Request: protocol.EncodeBase64URL(doc)})
		return b.APIRaw(http.MethodPost, "/v1/operations", body)
	}
	cmp("terminal.rename", renameOp, renameOp)
	for _, x := range world.alice.Machines() {
		if x.MachineID == m && (before == "" || x.Alias != before) {
			t.Fatalf("alice's machine after bob's rename: %+v, was %q", x, before)
		}
	}

	// A page built for alice, left open after this session became bob's: refused
	// as user_mismatch before the machine is looked up.
	for _, id := range []string{m, ghost} {
		body, _ := wire.Encode(wire.ChanHTTP, &wire.ConnectionCreateRequest{UserID: world.alice.UserID, MachineID: id,
			Resource: "trm_01J0000000000000000000000A", FPB: protocol.Fingerprint{1}.X5tS256(), Transport: "auto"})
		st, raw := b.APIRaw(http.MethodPost, "/v1/connections", body)
		if p, err := wire.Decode(wire.ChanHTTP, "problem", raw); st != http.StatusForbidden || err != nil ||
			p.(*wire.Problem).Code != "user_mismatch" || bytes.Contains(raw, []byte("turn:")) {
			t.Fatalf("bob's session, a page built for alice, machine %s: %d %s", id, st, raw)
		}
	}
	resp, raw := b.Raw(http.MethodGet, top.CP+"/v1/machines", nil,
		http.Header{"Sec-Fetch-Site": {"same-origin"}, UserHeader: {world.alice.UserID}})
	if p, err := wire.Decode(wire.ChanHTTP, "problem", raw); resp.StatusCode != http.StatusForbidden || err != nil || p.(*wire.Problem).Code != "user_mismatch" {
		t.Fatalf("bob's machines read by a page built for alice: %d %s", resp.StatusCode, raw)
	}
	sig, sresp, err := b.DialSignalAs(world.alice.UserID, nil)
	if err != nil {
		t.Fatalf("signaling from a page built for alice: %v %v", err, sresp)
	}
	select {
	case <-sig.Closed():
		if code := sig.CloseCode(); code != wire.SignalingUserMismatch {
			t.Fatalf("signaling from a page built for alice closed with %d", code)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("signaling from a page built for alice, under bob's session, stayed open")
	}
}

func TestControlChannelCannotBeTakenOver(t *testing.T) {
	setup(t)
	m := world.machines["a"]
	sig := aliceFor(t).Signal()
	id := createTerminal(t, sig, m, "takeover")
	c := connect(t, sig, m, id, "auto")
	defer c.Close()
	term, err := c.OpenTerminal(id, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	// The engine logs "control: <why>" whenever its control session ends;
	// nothing new may appear while the forged sessions come and go.
	engineLog := len(top.Log("a-engine.log"))
	d := websocket.Dialer{TLSClientConfig: top.TLSConfig(t), HandshakeTimeout: 10 * time.Second}
	u := "wss" + strings.TrimPrefix(top.CP, "https") + "/v1/engine/control"
	if ws, resp, err := d.Dial(u, http.Header{"Origin": {top.CP}}); err == nil {
		ws.Close()
		t.Fatal("a control socket with an Origin header was accepted")
	} else if resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Logf("control socket with Origin: %v", err)
	}
	for i := 0; i < 3; i++ {
		ws, _, err := d.Dial(u, nil)
		if err != nil {
			t.Fatal(err)
		}
		_, raw, err := ws.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		v, err := wire.Decode(wire.ChanControl, "", raw)
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := v.(*wire.AuthChallenge); !ok {
			t.Fatalf("first control message %T", v)
		}
		resp, _ := wire.Encode(wire.ChanControl, &wire.AuthResponse{Envelope: env(), MachineID: m, KeyVersion: 1,
			EngineTime: time.Now().UnixMilli(), Sig: protocol.EncodeBase64URL(make([]byte, 64))})
		_ = ws.WriteMessage(websocket.TextMessage, resp)
		code := 0
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				if ce, ok := err.(*websocket.CloseError); ok {
					code = ce.Code
				}
				break
			}
		}
		ws.Close()
		if code != wire.CloseAuthFailed {
			t.Fatalf("a forged auth.response ended with %d, want 4001", code)
		}
	}
	// A session superseded before the signature was checked shows here as a
	// close and a reconnect, whatever Online says by the time it is read.
	time.Sleep(3 * time.Second)
	for _, line := range strings.Split(top.Log("a-engine.log")[engineLog:], "\n") {
		if strings.Contains(line, " control: ") {
			t.Errorf("machine a's control session ended during the forged logins: %s", line)
		}
	}
	for _, x := range aliceFor(t).Machines() {
		if x.MachineID == m && !x.Online {
			t.Fatal("machine a went offline")
		}
	}
	_ = term.Type("echo still-mine\r")
	if o, err := term.Expect("still-mine", 15*time.Second); err != nil {
		t.Fatalf("the forged sessions disturbed machine a: %v %q", err, o)
	}
}

// h is the user's relay handle, the same for every connection of the user
// (coturn's user-quota counts the user), and not the user ID.
func TestTURNCredentials(t *testing.T) {
	setup(t)
	anon := NewBrowser(t, top)
	body, _ := wire.Encode(wire.ChanHTTP, &wire.ConnectionCreateRequest{UserID: "u_signed_out", MachineID: world.machines["a"], Resource: "trm_01J0000000000000000000000A",
		FPB: protocol.Fingerprint{1}.X5tS256(), Transport: "auto"})
	if st, raw := anon.APIRaw(http.MethodPost, "/v1/connections", body); st != http.StatusUnauthorized || bytes.Contains(raw, []byte("turn:")) {
		t.Fatalf("an unauthenticated connection request: %d %s", st, raw)
	}
	sig := aliceFor(t).Signal()
	id := createTerminal(t, sig, world.machines["a"], "turn")
	var users []string
	for i := 0; i < 2; i++ {
		cert, der, _ := newCert()
		_ = cert
		st, code, cr := aliceFor(t).CreateConnection(world.machines["a"], id, "auto", protocol.CertificateFingerprint(der))
		if st != http.StatusCreated {
			t.Fatalf("create: %d %s", st, code)
		}
		for _, is := range cr.ICEServers {
			if is.Username == "" {
				continue
			}
			exp, err := strconv.ParseInt(strings.SplitN(is.Username, ":", 2)[0], 10, 64)
			if err != nil {
				t.Fatalf("username %q", is.Username)
			}
			if life := time.Until(time.Unix(exp, 0)); life > 600*time.Second || life < 0 {
				t.Fatalf("a TURN credential lives %s", life)
			}
			users = append(users, is.Username)
		}
	}
	if len(users) < 2 {
		t.Fatalf("no TURN credentials: %q", users)
	}
	handles := map[string]bool{}
	for _, u := range users {
		g := regexp.MustCompile(`^\d+:([a-z2-7]{16})$`).FindStringSubmatch(u)
		if g == nil {
			t.Fatalf("username %q is not <expiry>:<relay handle>", u)
		}
		if strings.Contains(strings.ToLower(world.aliceID), g[1]) || strings.Contains(g[1], strings.ToLower(world.aliceID[2:8])) {
			t.Fatalf("the handle %q shows the user ID %s", g[1], world.aliceID)
		}
		handles[g[1]] = true
	}
	if len(handles) != 1 {
		t.Fatalf("one user's connections carry %d relay handles (%q): coturn's user-quota would count each apart", len(handles), users)
	}
	// The per-user connect limit is 30 a minute.
	limited := false
	for i := 0; i < 40 && !limited; i++ {
		_, der, _ := newCert()
		st, code, _ := aliceFor(t).CreateConnection(world.machines["a"], id, "auto", protocol.CertificateFingerprint(der))
		limited = st == http.StatusTooManyRequests && code == "rate_limited"
	}
	if !limited {
		t.Fatal("40 connection requests in a minute were never rate limited")
	}
	// Let alice's sliding one-minute connect window clear, or the next test
	// that connects as her gets 429 rate_limited.
	time.Sleep(61 * time.Second)
}

func TestSignOutClosesLiveTerminals(t *testing.T) {
	setup(t)
	b := NewBrowser(t, top)
	b.Login(alice)
	sig := b.Signal()
	m := world.machines["b"]
	id := createTerminal(t, sig, m, "signout")
	c := connect(t, sig, m, id, "auto")
	term, err := c.OpenTerminal(id, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if st := b.Logout(); st != http.StatusNoContent {
		t.Fatalf("logout: %d", st)
	}
	select {
	case <-c.Dead():
	case <-time.After(10 * time.Second):
		t.Fatal("the live terminal outlived sign-out by 10 s")
	}
	t.Logf("closed %s after sign-out", time.Since(start).Round(10*time.Millisecond))
	if err := term.Ended(5 * time.Second); err != nil {
		t.Logf("terminal: %v", err)
	}
	select {
	case <-sig.Closed():
		if code := sig.CloseCode(); code != wire.SignalingSessionEnded {
			t.Fatalf("signaling closed with %d", code)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the signaling socket outlived sign-out")
	}
	if st, _ := b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("the session still works: %d", st)
	}
	if st, _, _ := b.CreateConnection(m, id, "auto", protocol.Fingerprint{2}); st != http.StatusUnauthorized {
		t.Fatalf("a signed-out session minted a permit: %d", st)
	}
}

// A measurement, not a gate: does a relayed terminal survive the expiry of
// 1-minute TURN credentials (E2E_CONTROL_CONFIG=control-ttl1m.json)?
// coturn's log (compose.log) says which side's refresh it refused.
func TestTURNExpiry(t *testing.T) {
	minutes, _ := strconv.Atoi(os.Getenv("LEM_E2E_TURN_MEASURE"))
	if minutes <= 0 {
		t.Skip("a measurement: LEM_E2E_TURN_MEASURE=<minutes> with E2E_CONTROL_CONFIG=control-ttl1m.json")
	}
	setup(t)
	sig := aliceFor(t).Signal()
	m := world.machines["a"]
	id := createTerminal(t, sig, m, "turn-expiry")
	start := time.Now()
	c, err := sig.Connect(m, id, ConnOpts{Transport: "relay", RelayOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, is := range c.Created.ICEServers {
		if is.Username != "" {
			exp, _ := strconv.ParseInt(strings.SplitN(is.Username, ":", 2)[0], 10, 64)
			t.Logf("TURN credential %s expires %s after the connection request", is.Username, time.Unix(exp, 0).Sub(start).Round(time.Second))
		}
	}
	path, _ := c.Path()
	t.Logf("selected path: %s", path)
	term, err := c.OpenTerminal(id, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	deadline := start.Add(time.Duration(minutes) * time.Minute)
	for n := 0; time.Now().Before(deadline); n++ {
		mark := fmt.Sprintf("tick-%d-", n)
		if err := term.Type("echo " + mark + "ok\r"); err != nil {
			t.Logf("RESULT: input failed %s after the connection request: %v (host close: %q)", time.Since(start).Round(time.Second), err, c.Reason())
			return
		}
		if _, err := term.Expect(mark+"ok", 20*time.Second); err != nil {
			t.Logf("RESULT: the relayed terminal stopped answering %s after the connection request: %v (host close: %q, connection dead: %v)",
				time.Since(start).Round(time.Second), err, c.Reason(), isClosed(c.Dead()))
			return
		}
		if n%6 == 0 {
			p, _ := c.Path()
			t.Logf("%s: alive, path %s", time.Since(start).Round(time.Second), p)
		}
		select {
		case <-c.Dead():
			t.Logf("RESULT: the connection ended %s after the connection request (host close: %q)", time.Since(start).Round(time.Second), c.Reason())
			return
		case <-time.After(10 * time.Second):
		}
	}
	t.Logf("RESULT: the relayed terminal was still working after %s (credentials expired after 1 min)", time.Since(start).Round(time.Second))
}

func isClosed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

func TestZZEgress(t *testing.T) {
	for _, addr := range []string{"1.1.1.1:443", "8.8.8.8:53", "[2606:4700:4700::1111]:443"} {
		if c, err := net.DialTimeout("tcp", addr, 3*time.Second); err == nil {
			c.Close()
			t.Fatalf("%s is reachable from the topology", addr)
		}
	}
	// Only the browsers and the probe also look up t labels (own tabs' hosts).
	allow := func(kinds string) *regexp.Regexp {
		return regexp.MustCompile(`^(app\.lem\.test|[` + kinds + `][a-z2-7]{20}\.` + regexp.QuoteMeta(top.Suffix) +
			`|idp\.lem\.test|github\.lem\.test|turn\.test|evil\.test|upstream\.test)$`)
	}
	query := regexp.MustCompile(`query\[[A-Z]+\] (\S+) from`)
	for log, allowed := range map[string]*regexp.Regexp{"dnsmasq.log": allow("art"), "dnsmasq-engine.log": allow("ar")} {
		ms := query.FindAllStringSubmatch(top.Log(log), -1)
		if len(ms) == 0 {
			t.Fatalf("precondition: no query in %s (unreadable?)", log)
		}
		for _, m := range ms {
			if !allowed.MatchString(m[1]) {
				t.Errorf("%s: a lookup of %q, outside the topology", log, m[1])
			}
		}
	}
}

func TestOtherIDIsNeverTheSameID(t *testing.T) {
	for _, c := range "0123456789ABCDEFGHJKMNPQRSTVWXYZ" {
		id := "app_01M8HM6Y7RYRGB51QBQR3S4G8" + string(c)
		if o := otherID(t, id); o == id || len(o) != len(id) || o[:len(o)-1] != id[:len(id)-1] {
			t.Fatalf("%s -> %s", id, o)
		}
	}
}
