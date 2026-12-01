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

package relaymeter

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/turn"
)

const (
	secret = "meter-test-secret-0123456789abcdef"
	cliPW  = "meter-test-cli-password"
	// relayIP is coturn's own relay address; peerIP a machine elsewhere.
	relayIP = "172.30.62.12"
	peerIP  = "198.51.100.7"
	realm   = "lem.test"
	alice   = "aaaaaaaaaaaaaaaa"
	bob     = "bbbbbbbbbbbbbbbb"
	ts      = "2026-11-30T13:50:51.776+0000 "
)

func info(msg string) string { return ts + "INFO " + msg }

func alloc(session, handle string) string {
	return info(fmt.Sprintf("allocation new, realm=<%s>, username=<1796047251:%s>, lifetime=600 (session %s)", realm, handle, session))
}

func use(session, user string, rb, sb int) string {
	return info(fmt.Sprintf("usage: realm=<%s>, username=<%s>, rp=1, rb=%d, sp=1, sb=%d (session %s)", realm, user, rb, sb, session))
}

func peerUse(session, user string, rb, sb int) string {
	return info(fmt.Sprintf("peer usage: realm=<%s>, username=<%s>, rp=1, rb=%d, sp=1, sb=%d (session %s)", realm, user, rb, sb, session))
}

func closed(session, user string) string {
	return info(fmt.Sprintf("closed (2nd stage), user <%s> realm <%s> origin <>, local 172.30.62.12:3478, remote 172.30.62.21:5000, reason: allocation timeout (session %s)", user, realm, session))
}

const banner = ts + "INFO Coturn Version Coturn-4.19.2 'Gorst'"

func u(handle string) string { return "1796047251:" + handle }

// The golden lines (coturn 4.19.2 in the harness, testdata): every line of
// the four kinds parses, and nothing else does; one session's bytes.
func TestGoldenLines(t *testing.T) {
	b, err := os.ReadFile("testdata/golden-4.19.2.log")
	if err != nil {
		t.Fatal(err)
	}
	p := NewParser(realm)
	counts := map[Kind]int{}
	var bytes097 int64
	for _, line := range strings.Split(strings.TrimRight(string(b), "\n"), "\n") {
		l, ok := p.Parse(line)
		want := Kind(0)
		switch {
		case strings.Contains(line, " INFO Coturn Version "):
			want = Banner
		case strings.Contains(line, " INFO allocation new, "):
			want = Alloc
		case strings.Contains(line, " INFO usage: "), strings.Contains(line, " INFO peer usage: "):
			want = Usage
		case strings.Contains(line, " INFO closed (2nd stage), "):
			want = Closed
		case strings.Contains(line, " INFO peer ") && strings.Contains(line, " lifetime updated: "):
			want = Perm
		}
		if ok != (want != 0) || l.Kind != want {
			t.Errorf("golden line parsed as %d (%v), want %d: %s", l.Kind, ok, want, line)
		}
		counts[l.Kind]++
		if l.Kind == Perm && l.Addr != "172.30.62.12" {
			t.Errorf("permission address %q", l.Addr)
		}
		if l.Kind == Usage && l.Session == "097000000000000001" {
			bytes097 += l.Bytes
		}
		if l.Kind == Alloc && l.Session == "097000000000000001" && l.Handle != "lj2emmxzo6q2qah7" {
			t.Errorf("TLS allocation handle %q", l.Handle)
		}
	}
	if counts[Banner] != 1 || counts[Alloc] != 5 || counts[Usage] != 10 || counts[Closed] != 5 || counts[Perm] != 12 {
		t.Fatalf("golden counts %v", counts)
	}
	if bytes097 != 928+5960+5468+304 {
		t.Fatalf("session 097's bytes %d", bytes097)
	}
}

// SECURE (Appendix C.3): lines that must charge no one: a username holding
// '>', ',', '=' (coturn keeps any username without a space), an ERROR
// "wrong username" line carrying a forged allocation, another realm,
// another level, a line coturn may have truncated, a username that is not
// <expiry>:<handle>.
func TestHostileLinesDoNotParse(t *testing.T) {
	p := NewParser(realm)
	forged := "allocation new, realm=<" + realm + ">, username=<1:" + alice + ">, lifetime=600 (session 000000000000000009)"
	for _, line := range []string{
		info("allocation new, realm=<" + realm + ">, username=<1:" + alice + ">,x>, lifetime=600 (session 000000000000000009)"),
		info("allocation new, realm=<" + realm + ">, username=<1:" + alice + "=,>, lifetime=600 (session 000000000000000009)"),
		ts + "ERROR wrong username: " + strings.ReplaceAll(forged, " ", "") + " (session 000000000000000009, check_stun_auth)",
		ts + "ERROR " + forged,
		ts + "WARNING " + forged,
		strings.Replace(info(forged), "<"+realm+">", "<evil.test>", 1),
		info("peer usage: realm=<evil.test>, username=<1:" + alice + ">, rp=1, rb=1, sp=1, sb=1 (session 000000000000000009)"),
		info("allocation new, realm=<" + realm + ">, username=<1:" + alice + "x>, lifetime=600 (session 000000000000000009)"),
		info("allocation new, realm=<" + realm + ">, username=<" + alice + ">, lifetime=600 (session 000000000000000009)"),
		info("realm <" + realm + "> user <" + strings.ReplaceAll(forged, " ", "") + ">: incoming packet ALLOCATE processed, success (session 000000000000000009)"),
		info("usage: realm=<" + realm + ">, username=<x>, rp=1, rb=1, sp=1, sb=1 (session 000000000000000009) "),
		info("usage: realm=<" + realm + ">, username=<x>, rp=1, rb=1, sp=1, sb=1, (session 000000000000000009)"),
		info("closed (2nd stage), user <x> realm <" + realm + "> origin <" + strings.Repeat("o", 1000) + " (session 000000000000000009)>, reason: x (session 000000000000000009)"),
		"garbage " + info(forged),
	} {
		if l, ok := p.Parse(line); ok {
			t.Errorf("SECURE: a hostile line counted as %+v: %s", l, line)
		}
	}
}

// fakeCP is the control plane's report endpoint: it checks the signature,
// keeps each report, and answers with over.
type fakeCP struct {
	mu      sync.Mutex
	reports []relay.Report
	over    []string
	down    bool
	reject  int // refuse the next this many reports with 400, as malformed
	refused int
	srv     *httptest.Server
}

func newFakeCP(t *testing.T) *fakeCP {
	f := &fakeCP{}
	key := turn.MeterKey(secret)
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.down {
			http.Error(w, "down", http.StatusBadGateway)
			return
		}
		body, _ := io.ReadAll(r.Body)
		if !relay.Verify(key, body, r.Header.Get(relay.SignatureHeader)) {
			t.Errorf("a report with a bad signature")
			http.Error(w, "sig", http.StatusUnauthorized)
			return
		}
		rep, err := relay.ParseReport(body)
		if err != nil || f.reject > 0 {
			// As the CP does: the body refused, 400.
			if f.reject > 0 {
				f.reject--
			}
			f.refused++
			http.Error(w, "bad_request", http.StatusBadRequest)
			return
		}
		f.reports = append(f.reports, rep)
		_ = json.NewEncoder(w).Encode(relay.Answer{Over: append([]string{}, f.over...)})
	}))
	t.Cleanup(f.srv.Close)
	return f
}

// counted sums the reports per handle, each (boot, seq) once.
func (f *fakeCP) counted() (map[string]int64, int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	seen := map[string]bool{}
	out := map[string]int64{}
	var unmapped int64
	for _, r := range f.reports {
		k := fmt.Sprint(r.CoturnBoot, r.Seq)
		if seen[k] {
			continue
		}
		seen[k] = true
		unmapped += r.Unmapped
		for _, u := range r.Usage {
			out[u.Handle] += u.Bytes
		}
	}
	return out, unmapped
}

// fakeCLI is coturn's telnet CLI: password prompt, cursor, cs.
type fakeCLI struct {
	mu        sync.Mutex
	cancelled []string
	logins    int
	ln        net.Listener
}

func newFakeCLI(t *testing.T) *fakeCLI {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeCLI{ln: ln}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go f.serve(c)
		}
	}()
	t.Cleanup(func() { ln.Close() })
	return f
}

func (f *fakeCLI) serve(c net.Conn) {
	defer c.Close()
	// Telnet negotiation first, as libtelnet sends it.
	fmt.Fprint(c, "\xff\xfb\x01\xff\xfb\x03TURN Server\r\nType '?' for help\r\nEnter password: \r\n")
	r := bufio.NewReader(c)
	authed := false
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		cmd := strings.TrimRight(line, "\r\n")
		switch {
		case !authed && cmd == cliPW:
			authed = true
			f.mu.Lock()
			f.logins++
			f.mu.Unlock()
			fmt.Fprint(c, "> ")
		case !authed:
			fmt.Fprint(c, "Enter password: \r\n")
		case strings.HasPrefix(cmd, "cs "):
			f.mu.Lock()
			f.cancelled = append(f.cancelled, strings.TrimPrefix(cmd, "cs "))
			f.mu.Unlock()
			fmt.Fprint(c, "> ")
		case cmd == "quit":
			return
		default:
			fmt.Fprint(c, "> ")
		}
	}
}

func (f *fakeCLI) got() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string{}, f.cancelled...)
}

type rig struct {
	ipsFile string
	t       *testing.T
	dir     string
	log     string
	cp      *fakeCP
	cli     *fakeCLI
	now     time.Time
	meter   *Meter
}

func newRig(t *testing.T) *rig {
	dir := t.TempDir()
	r := &rig{t: t, dir: dir, log: filepath.Join(dir, "turn.log"), cp: newFakeCP(t), cli: newFakeCLI(t),
		now: time.Unix(1_800_000_000, 0)}
	if err := os.WriteFile(r.log, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// As coturn's entrypoint writes it: its relay-ip and external-ip.
	r.ipsFile = filepath.Join(dir, "relay-ips")
	if err := os.WriteFile(r.ipsFile, []byte(relayIP+"\nnot-an-address\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	r.start()
	return r
}

// start (re)starts the meter from its state file, as a restarted
// container does.
func (r *rig) start() {
	m, err := New(Config{LogPath: r.log, StatePath: filepath.Join(r.dir, "state.json"),
		StatusPath: filepath.Join(r.dir, "status"), ReportURL: r.cp.srv.URL, Realm: realm, Key: turn.MeterKey(secret), RelayIPsFile: r.ipsFile,
		CLIAddr: r.cli.ln.Addr().String(), CLIPassword: cliPW, Now: func() time.Time { return r.now }})
	if err != nil {
		r.t.Fatal(err)
	}
	r.meter = m
}

func (r *rig) write(lines ...string) {
	f, err := os.OpenFile(r.log, os.O_APPEND|os.O_WRONLY|os.O_CREATE, 0o600)
	if err != nil {
		r.t.Fatal(err)
	}
	defer f.Close()
	for _, l := range lines {
		fmt.Fprintln(f, l)
	}
}

// step advances the clock by d and runs one step.
func (r *rig) step(d time.Duration) {
	r.now = r.now.Add(d)
	if err := r.meter.Step(context.Background()); err != nil {
		r.t.Fatal(err)
	}
}

func (r *rig) status() string {
	b, _ := os.ReadFile(filepath.Join(r.dir, "status"))
	return strings.TrimSpace(string(b))
}

// A mapped session's usage and peer usage go to its handle; a TLS
// allocation is mapped; reports come every interval, even empty, signed,
// numbered from 1.
func TestMeterCounts(t *testing.T) {
	r := newRig(t)
	r.write(banner, alloc("001000000000000001", alice),
		info("allocation new, realm=<"+realm+">, username=<"+u(bob)+">, lifetime=600, cipher=TLS_AES_256_GCM_SHA384, method=TLSv1.3 (session 002000000000000001)"),
		use("001000000000000001", u(alice), 100, 200), peerUse("001000000000000001", u(alice), 300, 400),
		use("002000000000000001", u(bob), 5, 5))
	r.step(relay.Interval)
	r.step(relay.Interval)
	got, unmapped := r.cp.counted()
	// alice: the client side's sb 200 and the peer side's sb 400; never
	// the client side's rb (requests, or what reached a peer: its sb) nor
	// the peer side's rb (strangers' UDP among it). bob: sb 5.
	if got[alice] != 600 || got[bob] != 5 || unmapped != 0 {
		t.Fatalf("counted %v, unmapped %d", got, unmapped)
	}
	r.cp.mu.Lock()
	defer r.cp.mu.Unlock()
	if len(r.cp.reports) < 2 || r.cp.reports[0].Seq != 1 || r.cp.reports[1].Seq != 2 || r.cp.reports[1].CoturnBoot != r.cp.reports[0].CoturnBoot {
		t.Fatalf("reports %+v", r.cp.reports)
	}
	if r.cp.reports[0].Allocs != 2 {
		t.Fatalf("allocs %d", r.cp.reports[0].Allocs)
	}
}

// SECURE (Appendix C.4): a session no "allocation new" mapped, or one
// whose usage line names another username, charges no one: its relayed
// (peer) bytes are unmapped. After a coturn restart (a banner), an old
// session ID is forgotten: a session reusing it charges no one.
func TestMeterUnmapped(t *testing.T) {
	r := newRig(t)
	r.write(banner, alloc("001000000000000001", alice),
		peerUse("009000000000000001", u(alice), 0, 1000), // never allocated
		peerUse("001000000000000001", u(bob), 0, 2000),   // not the session's username
		banner, // coturn restarted
		peerUse("001000000000000001", u(alice), 0, 4000), // an old ID, reused
		closed("001000000000000001", u(alice)),           // and closed
		peerUse("001000000000000001", u(alice), 0, 8000)) // still nobody's
	r.step(relay.Interval)
	r.step(relay.Interval)
	got, unmapped := r.cp.counted()
	if got[alice] != 0 || got[bob] != 0 {
		t.Fatalf("SECURE: unmapped usage was charged: %v", got)
	}
	if unmapped != 1000+2000+4000+8000 {
		t.Fatalf("unmapped %d", unmapped)
	}
	r.cp.mu.Lock()
	boots := map[string]bool{}
	for _, rep := range r.cp.reports {
		boots[rep.CoturnBoot] = true
	}
	r.cp.mu.Unlock()
	if len(boots) != 2 {
		t.Fatalf("SECURE: a coturn restart did not start a new boot: %v", boots)
	}
}

// SECURE (Appendix C.6): the sessions of a user the CP names over are
// ended with cs, and a new one as soon as it is seen; other users' are
// not.
func TestMeterEndsOverUsers(t *testing.T) {
	r := newRig(t)
	r.cp.over = []string{alice}
	r.write(banner, alloc("001000000000000001", alice), alloc("002000000000000001", bob))
	r.step(relay.Interval)
	r.step(time.Second)
	if got := r.cli.got(); len(got) != 1 || got[0] != "001000000000000001" {
		t.Fatalf("SECURE: cs sent for %v, want alice's session only", got)
	}
	r.write(alloc("003000000000000001", alice))
	r.step(time.Second)
	got := r.cli.got()
	if len(got) != 2 || got[1] != "003000000000000001" {
		t.Fatalf("SECURE: a new session of an over user: cs %v", got)
	}
	// Ended: coturn logs the final usage and the close; it is charged, and
	// not ended again.
	r.write(use("001000000000000001", u(alice), 10, 10), closed("001000000000000001", u(alice)))
	r.step(10 * time.Second)
	if c, _ := r.cp.counted(); c[alice] != 10 {
		t.Fatalf("the final usage: %v", c)
	}
	for _, s := range r.cli.got()[2:] {
		if s == "001000000000000001" {
			t.Fatal("a closed session was ended again")
		}
	}
}

// SECURE (Appendix C.6): with no acknowledged report for 60 s every mapped
// session is ended, and the status warns; reports sent again once the CP
// is back count once.
func TestMeterEndsAllWhenUnacknowledged(t *testing.T) {
	r := newRig(t)
	r.write(banner, alloc("001000000000000001", alice), alloc("002000000000000001", bob),
		use("001000000000000001", u(alice), 50, 50))
	r.step(relay.Interval)
	r.cp.mu.Lock()
	r.cp.down = true
	r.cp.mu.Unlock()
	for i := 0; i < 5; i++ {
		r.step(relay.Interval)
		r.write(use("002000000000000001", u(bob), 0, 1))
	}
	if len(r.cli.got()) != 0 || r.status() != "ok" {
		t.Fatalf("within 60 s: cs %v, status %q", r.cli.got(), r.status())
	}
	r.step(relay.Interval + time.Second)
	got := r.cli.got()
	if len(got) != 2 {
		t.Fatalf("SECURE: 61 s without an acknowledged report: cs %v, want both sessions", got)
	}
	if !strings.HasPrefix(r.status(), "warn ") {
		t.Fatalf("SECURE: status %q", r.status())
	}
	r.cp.mu.Lock()
	r.cp.down = false
	r.cp.mu.Unlock()
	r.step(relay.Interval)
	r.step(relay.Interval)
	if c, _ := r.cp.counted(); c[alice] != 50 || c[bob] != 5 {
		t.Fatalf("after the outage: %v", c)
	}
	if r.status() != "ok" {
		t.Fatalf("status %q", r.status())
	}
}

// A restarted meter resumes from its state: nothing counted twice or
// lost, its unacknowledged report sent first, the map kept.
func TestMeterResumes(t *testing.T) {
	r := newRig(t)
	r.write(banner, alloc("001000000000000001", alice), use("001000000000000001", u(alice), 0, 1))
	r.step(relay.Interval) // seq 1, acknowledged
	r.cp.mu.Lock()
	r.cp.down = true
	r.cp.mu.Unlock()
	r.write(use("001000000000000001", u(alice), 0, 10))
	r.step(relay.Interval) // seq 2 cut, not acknowledged
	r.write(use("001000000000000001", u(alice), 0, 100))
	r.meter.read() // read but not cut: lost with the process, read again
	r.start()
	r.cp.mu.Lock()
	r.cp.down = false
	r.cp.mu.Unlock()
	r.write(use("001000000000000001", u(alice), 0, 1000))
	r.step(relay.Interval)
	r.step(relay.Interval)
	if c, unmapped := r.cp.counted(); c[alice] != 1111 || unmapped != 0 {
		t.Fatalf("after a restart: %v, unmapped %d", c, unmapped)
	}
}

// coturn's log is rotated by rename and SIGHUP: the old file is drained,
// then the new one read from its start; a meter restarted in between
// finds the old file under <path>.1.
func TestMeterRotation(t *testing.T) {
	r := newRig(t)
	r.write(banner, alloc("001000000000000001", alice), use("001000000000000001", u(alice), 0, 1))
	r.step(relay.Interval)
	r.write(use("001000000000000001", u(alice), 0, 10))
	if err := os.Rename(r.log, r.log+".1"); err != nil {
		t.Fatal(err)
	}
	// coturn writes to the renamed file until it reopens.
	f, _ := os.OpenFile(r.log+".1", os.O_APPEND|os.O_WRONLY, 0o600)
	fmt.Fprintln(f, use("001000000000000001", u(alice), 0, 100))
	f.Close()
	r.start() // restarted between the rename and coturn's reopen
	r.write(use("001000000000000001", u(alice), 0, 1000))
	r.step(relay.Interval)
	r.step(relay.Interval)
	if c, unmapped := r.cp.counted(); c[alice] != 1111 || unmapped != 0 {
		t.Fatalf("across a rotation: %v, unmapped %d", c, unmapped)
	}
}

// The CLI client logs in with the derived password and ends each session
// with cs, one line per answer.
func TestCLICancel(t *testing.T) {
	cli := newFakeCLI(t)
	c := &CLI{Addr: cli.ln.Addr().String(), Password: cliPW, Timeout: 2 * time.Second}
	if err := c.Cancel([]string{"001000000000000001", "002000000000000001"}); err != nil {
		t.Fatal(err)
	}
	if got := cli.got(); len(got) != 2 {
		t.Fatalf("cs %v", got)
	}
	bad := &CLI{Addr: cli.ln.Addr().String(), Password: "wrong", Timeout: 300 * time.Millisecond}
	if err := bad.Cancel([]string{"003000000000000001"}); err == nil {
		t.Fatal("a wrong password logged in")
	}
}

// SECURE (review relay-allowance-1 B-1): any TCP or TLS client, with no
// account, makes coturn log client-side usage for its unauthenticated
// session (an empty or chosen username, its bytes counted before any
// check). That is never unmapped usage, so no stranger can trip the CP's
// 50 MB fail-closed; relayed (peer) bytes of an unmapped session are.
func TestMeterUnauthenticatedUsageIsNoTrigger(t *testing.T) {
	r := newRig(t)
	r.write(banner,
		use("005000000000000001", "", 0, 60_000_000),
		peerUse("005000000000000001", "", 0, 0),
		use("006000000000000001", u(alice), 30_000_000, 30_000_000))
	r.step(relay.Interval)
	if got, unmapped := r.cp.counted(); unmapped != 0 || got[alice] != 0 {
		t.Fatalf("SECURE: an unauthenticated session's client bytes were reported: unmapped %d, charged %v", unmapped, got)
	}
	r.write(peerUse("007000000000000001", u(alice), 0, 51_000_000))
	r.step(relay.Interval)
	if _, unmapped := r.cp.counted(); unmapped != 51_000_000 {
		t.Fatalf("an unmapped session's relayed bytes: unmapped %d, want 51000000", unmapped)
	}
}

// The report carries the span it covers, so the CP's clamp is not the
// arrival spacing (review relay-allowance-1 S-2).
func TestMeterReportSpan(t *testing.T) {
	r := newRig(t)
	r.write(banner)
	r.step(relay.Interval)
	r.cp.mu.Lock()
	r.cp.down = true
	r.cp.mu.Unlock()
	r.step(relay.Interval) // cut, not acknowledged
	for i := 0; i < 5; i++ {
		r.step(relay.Interval)
	}
	r.cp.mu.Lock()
	r.cp.down = false
	r.cp.mu.Unlock()
	r.step(relay.Interval) // the queued one
	r.step(relay.Interval) // the catch-up: since the queued cut, 70 s
	r.cp.mu.Lock()
	defer r.cp.mu.Unlock()
	last := r.cp.reports[len(r.cp.reports)-1]
	if last.SpanMS != (7 * relay.Interval).Milliseconds() {
		t.Fatalf("the catch-up report says it covers %d ms, want %d", last.SpanMS, (7 * relay.Interval).Milliseconds())
	}
}

// SECURE (review relay-allowance-1 S-1): a CLI that refuses the meter's
// password turns the status to warn, even with nothing to end; one that
// takes it, back to ok.
func TestMeterCLIFailureWarns(t *testing.T) {
	r := newRig(t)
	r.write(banner)
	r.step(relay.Interval)
	if r.status() != "ok" {
		t.Fatalf("status %q", r.status())
	}
	r.meter.cli.Password = "wrong"
	r.meter.cli.Timeout = 300 * time.Millisecond
	r.step(relay.Interval)
	if !strings.HasPrefix(r.status(), "warn coturn cli:") {
		t.Fatalf("SECURE: the CLI refused the password and the status is %q", r.status())
	}
	r.meter.cli.Password = cliPW
	r.step(relay.Interval)
	if r.status() != "ok" {
		t.Fatalf("the CLI back: status %q", r.status())
	}
}

// SECURE (review relay-allowance-1 S-5): with no log file the meter
// reports nothing and says so in its status.
func TestMeterMissingLogWarns(t *testing.T) {
	r := newRig(t)
	if err := os.Remove(r.log); err != nil {
		t.Fatal(err)
	}
	r.start()
	r.step(relay.Interval)
	if !strings.HasPrefix(r.status(), "warn coturn's log file") {
		t.Fatalf("SECURE: no log file, status %q", r.status())
	}
	r.write(banner)
	r.step(relay.Interval)
	if r.status() != "ok" {
		t.Fatalf("the log back: status %q", r.status())
	}
}

// Rotation without a restart: a line coturn writes to the old file after
// the rename, even after the new file exists, is counted (review
// relay-allowance-1 S-4).
func TestMeterRotationLateLine(t *testing.T) {
	r := newRig(t)
	r.write(banner, alloc("001000000000000001", alice), use("001000000000000001", u(alice), 0, 1))
	r.step(relay.Interval)
	if err := os.Rename(r.log, r.log+".1"); err != nil {
		t.Fatal(err)
	}
	r.write(use("001000000000000001", u(alice), 0, 1000)) // the new file
	// coturn's last line to the old file lands between the tailer's end of
	// file and its look at the name.
	late := false
	r.meter.tail.onEOF = func() {
		if late {
			return
		}
		late = true
		f, _ := os.OpenFile(r.log+".1", os.O_APPEND|os.O_WRONLY, 0o600)
		fmt.Fprintln(f, use("001000000000000001", u(alice), 0, 10))
		f.Close()
	}
	r.step(relay.Interval)
	r.step(relay.Interval)
	if c, _ := r.cp.counted(); c[alice] != 1011 {
		t.Fatalf("across a rotation with a late line: %v, want 1011", c)
	}
}

// relay-meter-key prints K_m for a secret on stdin, the meter's only key.
func TestKeyMain(t *testing.T) {
	var out, errb strings.Builder
	if code := KeyMain(strings.NewReader(secret+"\n"), &out, &errb); code != 0 {
		t.Fatalf("exit %d: %s", code, errb.String())
	}
	if got, want := strings.TrimSpace(out.String()), fmt.Sprintf("%x", turn.MeterKey(secret)); got != want {
		t.Fatalf("key %s, want %s", got, want)
	}
	if code := KeyMain(strings.NewReader("short"), &out, &errb); code == 0 {
		t.Fatal("a short secret was taken")
	}
}

// SECURE (review relay-allowance-2 S-8): coturn counts a datagram that
// reaches a relay port before it checks the permission, so a stranger
// spraying UDP at the relay ports makes peer-side received bytes on any
// allocation. They are charged to no one: not to the user holding the
// port, not to the unmapped total that closes relay for everyone. What a
// permitted peer sends is charged as the client side's sb.
func TestMeterPeerSprayNotCharged(t *testing.T) {
	r := newRig(t)
	r.write(banner, alloc("001000000000000001", alice),
		peerUse("001000000000000001", u(alice), 60_000_000, 0), // the spray, at alice's relay port
		peerUse("009000000000000001", u(bob), 60_000_000, 0),   // at a port the meter did not map
		use("001000000000000001", u(alice), 5, 7))              // what alice's own client moved
	r.step(relay.Interval)
	got, unmapped := r.cp.counted()
	if got[alice] != 7 || unmapped != 0 {
		t.Fatalf("SECURE: an unpermitted peer flood was charged: alice %d (want 7), unmapped %d (want 0)", got[alice], unmapped)
	}
}

// SECURE (review relay-allowance-2 B-4): after a control-plane outage of
// 12 minutes, longer than the span a report may claim, the meter catches
// up and is acknowledged again: the catch-up report claims MaxSpan, which
// the CP takes, rather than a span it would refuse for ever.
func TestMeterLongOutageRecovers(t *testing.T) {
	r := newRig(t)
	r.write(banner, alloc("001000000000000001", alice))
	r.step(relay.Interval)
	r.cp.mu.Lock()
	r.cp.down = true
	r.cp.mu.Unlock()
	for i := 0; i < 72; i++ { // 12 minutes
		r.step(relay.Interval)
	}
	r.write(use("001000000000000001", u(alice), 3, 4))
	r.cp.mu.Lock()
	r.cp.down = false
	r.cp.mu.Unlock()
	for i := 0; i < 3; i++ {
		r.step(relay.Interval)
	}
	if r.status() != "ok" {
		t.Fatalf("SECURE: 30 s after a 12-minute outage the meter's status is %q (refused %d reports)", r.status(), r.cp.refused)
	}
	r.cp.mu.Lock()
	defer r.cp.mu.Unlock()
	if r.cp.refused != 0 {
		t.Fatalf("SECURE: the CP refused %d reports after the outage", r.cp.refused)
	}
	max := int64(0)
	for _, rep := range r.cp.reports {
		if rep.SpanMS > max {
			max = rep.SpanMS
		}
	}
	if max != relay.MaxSpan.Milliseconds() {
		t.Fatalf("the catch-up report claims %d ms, want MaxSpan %d", max, relay.MaxSpan.Milliseconds())
	}
}

// A report the CP refuses as malformed (400) is dropped, not re-sent for
// ever behind every later one: the next report is acknowledged, and the
// status warns that usage was lost (review relay-allowance-2 B-4).
func TestMeterDropsRefusedReport(t *testing.T) {
	r := newRig(t)
	r.write(banner, alloc("001000000000000001", alice), use("001000000000000001", u(alice), 1, 1))
	r.cp.mu.Lock()
	r.cp.reject = 1
	r.cp.mu.Unlock()
	r.step(relay.Interval)
	r.write(use("001000000000000001", u(alice), 10, 10))
	r.step(relay.Interval)
	if c, _ := r.cp.counted(); c[alice] != 10 {
		t.Fatalf("after a dropped report: %v, want 10 (the refused report's 1 lost)", c)
	}
	if !strings.HasPrefix(r.status(), "warn a report the control plane refused") {
		t.Fatalf("status %q", r.status())
	}
	r.now = r.now.Add(time.Hour)
	r.step(relay.Interval)
	if r.status() != "ok" {
		t.Fatalf("an hour later: status %q", r.status())
	}
}

func perm(session, addr string) string {
	return info(fmt.Sprintf("peer %s lifetime updated: 300 (session %s)", addr, session))
}

// A relayed transfer of 1 MB charges 1 MB, once, in each topology (owner,
// 2026-11-30: the allowance measures the user's own data, each delivered
// byte once). The client side's figures carry coturn's framing on top of
// the payload in real logs; the peer side's are payload only.
func TestMeterChargesEachByteOnce(t *testing.T) {
	const mb = 1_000_000
	for _, tc := range []struct {
		name  string
		lines []string
	}{
		// Sender and receiver both on relay (relay only, both ends): the
		// byte leaves the sender's allocation to the receiver's, which
		// is a peer at this server's own relay address, and reaches the
		// receiver's client. Charged once, as the sender's peer-side sb.
		{"both ends relayed", []string{
			alloc("001000000000000001", alice), perm("001000000000000001", relayIP),
			alloc("002000000000000001", alice), perm("002000000000000001", relayIP),
			use("001000000000000001", u(alice), mb+40_000, 2_000), // the sender's client: payload and framing in
			peerUse("001000000000000001", u(alice), 0, mb),        // out to the receiver's allocation
			peerUse("002000000000000001", u(alice), mb, 0),        // in from the sender's allocation
			use("002000000000000001", u(alice), 0, mb),            // to the receiver's client
		}},
		// Only the sender on relay (an auto connection, the browser
		// uploading to a machine reached direct).
		{"only the sender relayed", []string{
			alloc("001000000000000001", alice), perm("001000000000000001", peerIP),
			use("001000000000000001", u(alice), mb+40_000, 0),
			peerUse("001000000000000001", u(alice), 0, mb),
		}},
		// Only the receiver on relay (the browser downloading from a
		// machine that sends direct to its relay address).
		{"only the receiver relayed", []string{
			alloc("002000000000000001", alice), perm("002000000000000001", peerIP),
			peerUse("002000000000000001", u(alice), mb, 0),
			use("002000000000000001", u(alice), 0, mb),
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newRig(t)
			r.write(append([]string{banner}, tc.lines...)...)
			r.step(relay.Interval)
			if c, unmapped := r.cp.counted(); c[alice] != mb || unmapped != 0 {
				t.Fatalf("a 1 MB transfer charged %d bytes (unmapped %d), want exactly %d", c[alice], unmapped, mb)
			}
		})
	}
}

// SECURE: a session may skip the client-side charge only while every peer
// it permits is this server itself; one permission elsewhere, before or
// after, and what reaches its client is charged (so no user can make an
// outside download look like an internal one). No permission yet counts as
// elsewhere.
func TestMeterInternalOnlyWhenEveryPeerIs(t *testing.T) {
	r := newRig(t)
	r.write(banner,
		alloc("001000000000000001", alice), perm("001000000000000001", relayIP), perm("001000000000000001", peerIP),
		perm("001000000000000001", relayIP), use("001000000000000001", u(alice), 0, 1000),
		alloc("002000000000000001", alice), use("002000000000000001", u(alice), 0, 100))
	r.step(relay.Interval)
	if c, _ := r.cp.counted(); c[alice] != 1100 {
		t.Fatalf("SECURE: a session that permits a peer elsewhere, or none yet, charged %d of 1100", c[alice])
	}
}

// SECURE (review relay-allowance-4 N-a): the meter takes coturn's relay
// addresses only from the file coturn's entrypoint writes. Without it, no
// session is internal: a byte between two allocations here is charged
// twice, never not at all.
func TestMeterRelayIPsFromCoturnOnly(t *testing.T) {
	r := newRig(t)
	if err := os.Remove(r.ipsFile); err != nil {
		t.Fatal(err)
	}
	r.write(banner,
		alloc("001000000000000001", alice), perm("001000000000000001", relayIP),
		alloc("002000000000000001", alice), perm("002000000000000001", relayIP),
		peerUse("001000000000000001", u(alice), 0, 1000),
		use("002000000000000001", u(alice), 0, 1000))
	r.step(relay.Interval)
	if c, _ := r.cp.counted(); c[alice] != 2000 {
		t.Fatalf("SECURE: with no address from coturn, a byte between two allocations charged %d of 2000", c[alice])
	}
}
