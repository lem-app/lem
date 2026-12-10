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

package loopback

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback/loopbacktest"
)

// procRow is one /proc/net/tcp* row with its inode.
type procRow struct {
	ap    string
	st    uint8
	uid   uint32
	inode uint64
}

// writeTables writes <root>/net/tcp and tcp6 with the rows' inodes.
func writeTables(t *testing.T, root string, v4, v6 []procRow) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(root, "net"), 0o700); err != nil {
		t.Fatal(err)
	}
	for name, in := range map[string][]procRow{"tcp": v4, "tcp6": v6} {
		lines := []string{header}
		for i, r := range in {
			l := row(i, netip.MustParseAddrPort(r.ap), r.st, r.uid)
			l = strings.Replace(l, " 1234 1 ", fmt.Sprintf(" %d 1 ", r.inode), 1)
			lines = append(lines, l)
		}
		if err := os.WriteFile(filepath.Join(root, "net", name), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// fakeProcess writes <root>/<pid> with a status of uid, a comm and fd
// links to the given socket inodes.
func fakeProcess(t *testing.T, root string, pid int, uid uint32, comm string, inodes ...uint64) {
	t.Helper()
	dir := filepath.Join(root, strconv.Itoa(pid))
	if err := os.MkdirAll(filepath.Join(dir, "fd"), 0o700); err != nil {
		t.Fatal(err)
	}
	status := fmt.Sprintf("Name:\t%s\nUid:\t%d\t%d\t%d\t%d\n", comm, uid, uid, uid, uid)
	if err := os.WriteFile(filepath.Join(dir, "status"), []byte(status), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "comm"), []byte(comm+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Symlink("/dev/null", filepath.Join(dir, "fd", "0"))
	for i, ino := range inodes {
		if err := os.Symlink(fmt.Sprintf("socket:[%d]", ino), filepath.Join(dir, "fd", strconv.Itoa(3+i))); err != nil {
			t.Fatal(err)
		}
	}
}

func byPort(ds []Discovered) map[uint16]Discovered {
	m := map[uint16]Discovered{}
	for _, d := range ds {
		m[d.Port] = d
	}
	return m
}

// The listing over a fixture /proc: only what a dial to 127.0.0.1 or ::1
// would find a listener for, with app.create's address precedence, the
// owner of each, process names for the engine's user's own listeners
// only, apps and the engine's own sockets left out.
func TestDiscoverProcFixture(t *testing.T) {
	root := t.TempDir()
	writeTables(t, root, []procRow{
		{"127.0.0.1:3000", stListen, me, 5001},    // own, named by pid 100
		{"0.0.0.0:11434", stListen, other, 5002},  // another user's wildcard
		{"10.0.0.7:7000", stListen, me, 5003},     // a non-loopback bind only: left out
		{"127.0.0.1:4000", stListen, other, 5004}, // v4 foreign, ::1 own: ::1 wins
		{"127.0.0.1:5000", stListen, me, 5005},    // the engine's own socket: left out
		{"127.0.0.1:6000", stListen, me, 5006},    // already an app: left out
		{"127.0.0.1:8000", 0x01, me, 5007},        // ESTABLISHED, not a listener
		{"127.0.0.1:9000", stListen, me, 5008},    // two users on one port: ambiguous
		{"127.0.0.1:9000", stListen, other, 5009},
		{"127.0.0.2:9100", stListen, me, 5010}, // another loopback address: the guard never dials it
	}, []procRow{
		{"[::1]:4000", stListen, me, 6001},
		{"[::]:8080", stListen, me, 6002}, // dual-stack: serves 127.0.0.1
	})
	fakeProcess(t, root, 100, me, "vite", 5001)
	fakeProcess(t, root, 101, me, "python3", 6002)
	fakeProcess(t, root, 200, other, "ollama", 5002) // another user's: never read for a name
	fakeProcess(t, root, 300, me, "lem", 5005)       // the engine
	fakeProcess(t, root, 102, me, "bad\x1bname", 6001)
	got, truncated, err := Discover(context.Background(), DiscoverRequest{EngineUID: me, ProcRoot: root, SelfPID: 300, Skip: map[uint16]bool{6000: true}})
	if err != nil || truncated {
		t.Fatalf("%v %v", err, truncated)
	}
	ports := []uint16{}
	for _, d := range got {
		ports = append(ports, d.Port)
	}
	if fmt.Sprint(ports) != "[3000 4000 8080 9000 11434]" {
		t.Fatalf("ports %v, want [3000 4000 8080 9000 11434]", ports)
	}
	m := byPort(got)
	l4, l6 := netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("::1")
	if d := m[3000]; d.Addr != l4 || d.Foreign || d.UID != nil || d.Process != "vite" {
		t.Errorf("3000: %+v", d)
	}
	if d := m[4000]; d.Addr != l6 || d.Foreign || d.Process != "" {
		t.Errorf("4000: own ::1 wins over another user's 127.0.0.1; a name with a control byte is none: %+v", d)
	}
	if d := m[8080]; d.Addr != l4 || d.Foreign || d.Process != "python3" {
		t.Errorf("8080: %+v", d)
	}
	if d := m[9000]; !d.Foreign || d.UID != nil || d.Process != "" {
		t.Errorf("9000: several users: foreign, no uid, no name: %+v", d)
	}
	if d := m[11434]; !d.Foreign || d.UID == nil || *d.UID != other || d.Process != "" || d.Addr != l4 {
		t.Errorf("11434: another user's, no name read: %+v", d)
	}
}

// The listing is capped at MaxDiscovered, lowest ports kept, and says so.
func TestDiscoverCap(t *testing.T) {
	root := t.TempDir()
	var rows []procRow
	for p := 20000; p < 20000+MaxDiscovered+50; p++ {
		rows = append(rows, procRow{fmt.Sprintf("127.0.0.1:%d", p), stListen, me, uint64(p)})
	}
	writeTables(t, root, rows, nil)
	got, truncated, err := Discover(context.Background(), DiscoverRequest{EngineUID: me, ProcRoot: root})
	if err != nil || !truncated || len(got) != MaxDiscovered || got[0].Port != 20000 || got[MaxDiscovered-1].Port != 20000+MaxDiscovered-1 {
		t.Fatalf("%d listed, truncated %v, %v", len(got), truncated, err)
	}
}

// A table that does not parse, or cannot be read, fails the scan, as it
// fails the guard: never an answer from a partial view.
func TestDiscoverFailsClosed(t *testing.T) {
	root := t.TempDir()
	writeTables(t, root, []procRow{{"127.0.0.1:3000", stListen, me, 1}}, nil)
	bad := filepath.Join(root, "net", "tcp")
	b, _ := os.ReadFile(bad)
	if err := os.WriteFile(bad, append(b, []byte("   9: garbage\n")...), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, _, err := Discover(context.Background(), DiscoverRequest{EngineUID: me, ProcRoot: root}); err == nil {
		t.Fatalf("a malformed table answered %+v", got)
	}
	if _, _, err := Discover(context.Background(), DiscoverRequest{EngineUID: me, ProcRoot: filepath.Join(root, "missing")}); err == nil {
		t.Fatal("a missing table answered")
	}
}

// Over the recorded darwin tables (pcblist_n), as the runner user: the
// same listing rules apply, and names are left out off darwin.
func TestDiscoverPcblistFixtures(t *testing.T) {
	for _, f := range pcblistFixtures {
		tb, err := ParsePcblist(fixture(t, f.name, f.sha256))
		if err != nil {
			t.Fatal(err)
		}
		for _, s := range append(append([]Socket{}, tb.TCP...), tb.TCP6...) {
			if s.State == stListen {
				t.Logf("%s: %v:%d uid %d so_last_pid %d so_e_pid %d", f.name, s.Addr, s.Port, s.UID, s.PID, s.EPID)
				if s.PID < 0 || s.PID > 1<<22 || s.EPID < 0 || s.EPID > 1<<22 {
					t.Errorf("%s: port %d: pids %d %d out of range (offsets?)", f.name, s.Port, s.PID, s.EPID)
				}
			}
		}
		got, _, _ := discover(tb, DiscoverRequest{EngineUID: fixtureRunnerUID}, "")
		m := byPort(got)
		l4, l6 := netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("::1")
		type want struct {
			addr    netip.Addr
			foreign bool
			uid     uint32
		}
		for p, w := range map[uint16]want{
			47011: {l4, true, fixtureForeignUID}, 47012: {l4, true, fixtureForeignUID}, 47013: {l4, true, fixtureForeignUID},
			47014: {l4, true, 0}, 47015: {l4, false, 0}, 47016: {l6, true, fixtureForeignUID}, 8765: {l4, false, 0}, 22: {l4, true, 0},
		} {
			d, ok := m[p]
			if !ok || d.Addr != w.addr || d.Foreign != w.foreign || (w.foreign && (d.UID == nil || *d.UID != w.uid)) || (!w.foreign && d.UID != nil) {
				t.Errorf("%s: %d: %+v, want %+v", f.name, p, d, w)
			}
		}
		if _, ok := m[49201]; ok {
			t.Errorf("%s: a TIME_WAIT socket is listed", f.name)
		}
	}
}

// ---- page titles: real sockets, the live tables (/proc on Linux, the
// kernel's pcblist_n on darwin, which the macOS CI job runs). A scan with
// titles reads loopbacktest.OwnProc on Linux, the live rows of this
// process's own sockets: the namespace's whole table would send GET / to
// every other test binary's listeners in the same container ----

func needProc(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "darwin" {
		return
	}
	if _, err := os.Stat("/proc/net/tcp"); err != nil {
		t.Skip("no /proc/net/tcp")
	}
}

// Live: the test's own listener is listed with this process's name (Linux
// comm, darwin p_comm: both "loopback.test"), and left out when this
// process is the engine (its sockets are the engine's own).
func TestDiscoverLiveNameAndSelf(t *testing.T) {
	needProc(t)
	s := serve(t, answer("200 OK", "<title>t</title>"))
	d, _ := discoverTitles(t, DiscoverRequest{ProcRoot: loopbacktest.OwnProc(t)}, s.port())
	if d.Foreign || !strings.HasPrefix(d.Process, "loopback") {
		t.Errorf("own listener: %+v, want this process's name", d)
	}
	got, _, err := Discover(context.Background(), DiscoverRequest{EngineUID: me, ProcRoot: "/proc", SelfPID: os.Getpid()})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := byPort(got)[s.port()]; ok {
		t.Errorf("the engine's own socket %d is listed", s.port())
	}
}

// server is a loopback listener that counts its accepts and answers each
// connection with handle.
type server struct {
	ln      net.Listener
	accepts atomic.Int32
	mu      sync.Mutex
	reqs    []string
}

func serve(t *testing.T, handle func(c net.Conn, s *server)) *server {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &server{ln: ln}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			s.accepts.Add(1)
			go func() {
				defer c.Close()
				handle(c, s)
			}()
		}
	}()
	return s
}

func (s *server) port() uint16 { return uint16(s.ln.Addr().(*net.TCPAddr).Port) }

// readRequest records the request's head.
func readRequest(c net.Conn, s *server) {
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	r := bufio.NewReader(c)
	var head strings.Builder
	for {
		l, err := r.ReadString('\n')
		head.WriteString(l)
		if err != nil || l == "\r\n" {
			break
		}
	}
	s.mu.Lock()
	s.reqs = append(s.reqs, head.String())
	s.mu.Unlock()
}

func answer(status, body string) func(net.Conn, *server) {
	return func(c net.Conn, s *server) {
		readRequest(c, s)
		_, _ = io.WriteString(c, "HTTP/1.1 "+status+"\r\nContent-Type: text/html\r\nContent-Length: "+strconv.Itoa(len(body))+"\r\n\r\n"+body)
	}
}

// discoverTitles runs Discover with titles over the real tables and
// returns the entry for port p.
func discoverTitles(t *testing.T, req DiscoverRequest, p uint16) (Discovered, time.Duration) {
	t.Helper()
	req.EngineUID, req.Titles = me, true
	start := time.Now()
	got, _, err := Discover(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	d, ok := byPort(got)[p]
	if !ok {
		t.Fatalf("port %d not listed in %+v", p, got)
	}
	return d, time.Since(start)
}

// One fixed GET / per own port, with a fixed header set, and its first
// <title> made plain: markup stays text, controls and bidi overrides go,
// whitespace collapses, 80 characters at most.
func TestDiscoverTitle(t *testing.T) {
	needProc(t)
	long := strings.Repeat("x", 200)
	s := serve(t, answer("200 OK", "<html><head><TITLE>\n  Vite \x07App\u202e &amp; <b>x</b>\t</TITLE><title>second</title></head></html>"))
	l := serve(t, answer("200 OK", "<title>"+long+"</title>"))
	d, _ := discoverTitles(t, DiscoverRequest{ProcRoot: loopbacktest.OwnProc(t)}, s.port())
	if d.Title != "Vite App & <b>x</b>" {
		t.Errorf("title %q", d.Title)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.reqs) != 1 {
		t.Fatalf("%d requests in one scan, want exactly 1", len(s.reqs))
	}
	if d2, _ := discoverTitles(t, DiscoverRequest{ProcRoot: loopbacktest.OwnProc(t), Skip: map[uint16]bool{s.port(): true}}, l.port()); d2.Title != strings.Repeat("x", TitleMaxRunes) {
		t.Errorf("long title %q", d2.Title)
	}
	want := fmt.Sprintf("GET / HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nUser-Agent: lem-engine-discovery\r\nAccept: text/html\r\nConnection: close\r\n\r\n", s.port())
	if s.reqs[0] != want {
		t.Errorf("SECURE: the title request is not the fixed one:\n%q\nwant\n%q", s.reqs[0], want)
	}
}

// SECURE: another user's listener is never connected to before the owner
// approves it: listed without a title, and it sees no connection. Two
// controls hold this end to end (the scan's Foreign skip and the guard's
// pin); TestSECUREDiscoverTitleSkipsForeignRows tests the skip alone.
func TestSECUREDiscoverNeverDialsAForeignListener(t *testing.T) {
	s := serve(t, answer("200 OK", "<title>secret</title>"))
	root := t.TempDir()
	writeTables(t, root, []procRow{{fmt.Sprintf("127.0.0.1:%d", s.port()), stListen, other, 1}}, nil)
	d, _ := discoverTitles(t, DiscoverRequest{ProcRoot: root}, s.port())
	time.Sleep(100 * time.Millisecond)
	if !d.Foreign || d.Title != "" || s.accepts.Load() != 0 {
		t.Fatalf("SECURE: another user's listener: %+v, %d accepts", d, s.accepts.Load())
	}
}

// SECURE: the title fetch dials through the dial guard, which re-reads the
// tables at dial time: a listener that is the engine user's when scanned
// and another user's when dialled (the guard's tables say so) sees no
// connection. A second dialer, or a guard not consulted, fails this.
func TestSECUREDiscoverTitleDialsThroughTheGuard(t *testing.T) {
	needProc(t)
	s := serve(t, answer("200 OK", "<title>secret</title>"))
	guardRoot := t.TempDir()
	writeTables(t, guardRoot, []procRow{{fmt.Sprintf("127.0.0.1:%d", s.port()), stListen, other, 1}}, nil)
	d, _ := discoverTitles(t, DiscoverRequest{ProcRoot: loopbacktest.OwnProc(t), GuardProcRoot: guardRoot}, s.port())
	time.Sleep(100 * time.Millisecond)
	if d.Foreign || d.Title != "" || s.accepts.Load() != 0 {
		t.Fatalf("SECURE: the guard was not consulted: %+v, %d accepts", d, s.accepts.Load())
	}
}

// No redirect is followed: a 3xx gives no title, and its target sees no
// connection.
func TestDiscoverTitleFollowsNoRedirect(t *testing.T) {
	needProc(t)
	target := serve(t, answer("200 OK", "<title>target</title>"))
	r := serve(t, func(c net.Conn, s *server) {
		readRequest(c, s)
		_, _ = io.WriteString(c, fmt.Sprintf("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:%d/\r\nContent-Length: 22\r\n\r\n<title>moved</title>xx", target.port()))
	})
	d, _ := discoverTitles(t, DiscoverRequest{ProcRoot: loopbacktest.OwnProc(t), Skip: map[uint16]bool{target.port(): true}}, r.port())
	time.Sleep(100 * time.Millisecond)
	if d.Title != "" || target.accepts.Load() != 0 {
		t.Fatalf("redirect: title %q, target accepts %d", d.Title, target.accepts.Load())
	}
}

// Bounds: a server that never answers and one that streams forever cost
// at most the per-port timeout; neither gives a title or fails the scan,
// and a port that is not HTTP is listed without one.
func TestDiscoverTitleBounds(t *testing.T) {
	needProc(t)
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	silent := serve(t, func(c net.Conn, _ *server) { <-stop })
	stream := serve(t, func(c net.Conn, s *server) {
		readRequest(c, s)
		_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<html><head>")
		chunk := []byte(strings.Repeat("<p>more</p>", 1000))
		for {
			select {
			case <-stop:
				return
			default:
			}
			if _, err := c.Write(chunk); err != nil {
				return
			}
		}
	})
	notHTTP := serve(t, func(c net.Conn, _ *server) { _, _ = io.WriteString(c, "SSH-2.0-OpenSSH_9.6\r\n") })
	for _, s := range []*server{silent, stream, notHTTP} {
		d, took := discoverTitles(t, DiscoverRequest{ProcRoot: loopbacktest.OwnProc(t)}, s.port())
		if d.Title != "" || took > TitleDeadline+time.Second {
			t.Errorf("port %d: title %q after %s", s.port(), d.Title, took)
		}
	}
	// The per-port bound: the silent server alone costs about TitleTimeout.
	start := time.Now()
	newTitleFetch(me, "/proc").titles(context.Background(), []Discovered{{Port: silent.port(), Addr: loop4}}, [][]Socket{nil})
	if took := time.Since(start); took > TitleTimeout+500*time.Millisecond {
		t.Errorf("a silent server held the fetch %s", took)
	}
}

func TestCleanTitle(t *testing.T) {
	for in, want := range map[string]string{
		"  a\n\tb  ":                  "a b",
		"\u202eevil\u200b\u2066x\x00": "evilx",
		"&lt;script&gt;":              "<script>",
		"caf\xc3":                     "caf",
		strings.Repeat("é", 100):      strings.Repeat("é", 60), // 120 bytes
		"":                            "",
		"\u00a0":                      "",
		// Blank fillers and format characters: a title of only these is
		// none, never a blank one.
		"\u3164":             "",
		"\u115f\u1160":       "",
		"\uffa0":             "",
		"\u2800\u2800":       "",
		"\u034f\u17b4\u17b5": "",
		"&#x3164;&#x2800;":   "",
		"a\u3164b\u2800c":    "abc",
		"ok\ufe0f":           "ok",
		"x\u0600y":           "xy",
	} {
		if got := CleanTitle(in); got != want {
			t.Errorf("CleanTitle(%q) = %q, want %q", in, got, want)
		}
	}
	if got := pageTitle([]byte("<title>\u3164 \u2800</title>")); got != "" {
		t.Errorf("a blank title is %q, want none", got)
	}
}

// ---- review 1: the order of the cut, the skip list, the bounds, the
// after-read check and the user-name budget ----

// The owner's own listeners are never cut for another user's: 201 other
// listeners at lower ports than one own listener still list the own one,
// first, and cut the other user's.
func TestDiscoverKeepsOwnListenersFirst(t *testing.T) {
	root := t.TempDir()
	var rows []procRow
	for p := 1025; p < 1025+MaxDiscovered+1; p++ {
		rows = append(rows, procRow{fmt.Sprintf("127.0.0.1:%d", p), stListen, other, uint64(p)})
	}
	rows = append(rows, procRow{"127.0.0.1:5173", stListen, me, 9999})
	writeTables(t, root, rows, nil)
	got, truncated, err := Discover(context.Background(), DiscoverRequest{EngineUID: me, ProcRoot: root})
	if err != nil || !truncated || len(got) != MaxDiscovered {
		t.Fatalf("%d listed, truncated %v, %v", len(got), truncated, err)
	}
	if got[0].Port != 5173 || got[0].Foreign {
		t.Fatalf("the own listener is not listed first: %+v", got[0])
	}
	for _, d := range got[1:] {
		if !d.Foreign {
			t.Fatalf("own after foreign: %+v", d)
		}
	}
	if got[1].Port != 1025 || got[MaxDiscovered-1].Port != 1025+MaxDiscovered-2 {
		t.Errorf("other users' listeners: %d..%d, want the lowest ports", got[1].Port, got[MaxDiscovered-1].Port)
	}
}

// recordDials is a titleFetch dialer that records each port and connects
// nothing.
func recordDials() (func(context.Context, netip.AddrPort) (net.Conn, error), func() []uint16) {
	var mu sync.Mutex
	var ports []uint16
	return func(_ context.Context, ap netip.AddrPort) (net.Conn, error) {
			mu.Lock()
			defer mu.Unlock()
			ports = append(ports, ap.Port())
			return nil, fmt.Errorf("not dialled")
		}, func() []uint16 {
			mu.Lock()
			defer mu.Unlock()
			return slices.Clone(ports)
		}
}

// The skip list: one table, and every port and process name on it is
// listed but never sent the request. A courtesy, not a control.
func TestDiscoverTitleSkipList(t *testing.T) {
	ports := map[uint16]bool{}
	procs := map[string]bool{}
	for _, e := range titleSkipList {
		if (e.port == 0) == (e.process == "") || e.why == "" {
			t.Errorf("entry %+v: one of port or process, and a reason", e)
		}
		ports[e.port], procs[e.process] = true, true
	}
	for _, p := range []uint16{22, 25, 53, 110, 143, 465, 587, 993, 995, 3306, 5432, 6379, 11211, 27017, 5678, 9229, 9230, 2375, 2376} {
		if !ports[p] {
			t.Errorf("port %d is not on the skip list", p)
		}
	}
	for _, n := range []string{"sshd", "redis-server", "postgres", "mysqld", "mariadbd", "mongod", "memcached", "nc", "ncat", "netcat", "socat", "debugpy", "dlv", "gdbserver"} {
		if !procs[n] {
			t.Errorf("process %q is not on the skip list", n)
		}
	}
	var ds []Discovered
	for i, e := range titleSkipList {
		d := Discovered{Port: e.port, Addr: loop4, Process: e.process}
		if d.Port == 0 {
			d.Port = uint16(40000 + i)
		}
		ds = append(ds, d)
	}
	ds = append(ds, Discovered{Port: 41000, Addr: loop4, Process: "vite"})
	f := newTitleFetch(me, "/proc")
	var dialled func() []uint16
	f.dial, dialled = recordDials()
	f.titles(context.Background(), ds, make([][]Socket, len(ds)))
	if got := dialled(); fmt.Sprint(got) != "[41000]" {
		t.Errorf("dialled %v, want only the listener off the skip list [41000]", got)
	}
}

// SECURE: the Foreign skip on its own, without the guard behind it: a
// dialer that would connect anything is never asked for another user's
// row.
func TestSECUREDiscoverTitleSkipsForeignRows(t *testing.T) {
	f := newTitleFetch(me, "/proc")
	var dialled func() []uint16
	f.dial, dialled = recordDials()
	u := other
	ds := []Discovered{{Port: 3000, Addr: loop4}, {Port: 3001, Addr: loop4, Foreign: true, UID: &u}, {Port: 3002, Addr: loop4, Foreign: true}}
	f.titles(context.Background(), ds, make([][]Socket, len(ds)))
	if got := dialled(); fmt.Sprint(got) != "[3000]" {
		t.Fatalf("SECURE: dialled %v, want only the own row [3000]", got)
	}
}

// The read cap: a title past TitleReadMax bytes of answer is never read,
// and one just inside it is.
func TestDiscoverTitleReadCap(t *testing.T) {
	needProc(t)
	late := serve(t, answer("200 OK", strings.Repeat(" ", TitleReadMax)+"<title>late</title>"))
	inside := serve(t, answer("200 OK", strings.Repeat(" ", TitleReadMax-512)+"<title>inside</title>"))
	d, _ := discoverTitles(t, DiscoverRequest{ProcRoot: loopbacktest.OwnProc(t)}, late.port())
	if d.Title != "" {
		t.Errorf("a title past %d bytes was read: %q", TitleReadMax, d.Title)
	}
	if d, _ := discoverTitles(t, DiscoverRequest{ProcRoot: loopbacktest.OwnProc(t)}, inside.port()); d.Title != "inside" {
		t.Errorf("a title inside the cap: %q", d.Title)
	}
}

// silentServers starts n listeners that accept and never answer.
func silentServers(t *testing.T, n int) []Discovered {
	t.Helper()
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	var ds []Discovered
	for range n {
		s := serve(t, func(c net.Conn, _ *server) { <-stop })
		ds = append(ds, Discovered{Port: s.port(), Addr: loop4})
	}
	return ds
}

func plainDial(ctx context.Context, ap netip.AddrPort) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, "tcp", ap.String())
}

// The overall deadline ends the fetch, whatever the per-port timeout:
// nine silent listeners, eight at once, each allowed 3 s, end at the
// 300 ms deadline (without it: about 6 s).
func TestDiscoverTitleDeadline(t *testing.T) {
	ds := silentServers(t, TitleConcurrency+1)
	f := newTitleFetch(me, "/proc")
	f.dial = plainDial
	f.lim = titleLimits{timeout: 3 * time.Second, deadline: 300 * time.Millisecond, concurrency: TitleConcurrency, readMax: TitleReadMax}
	start := time.Now()
	titles := f.titles(context.Background(), ds, make([][]Socket, len(ds)))
	if took := time.Since(start); took > 1500*time.Millisecond {
		t.Errorf("the fetch took %s past a 300 ms deadline", took)
	}
	if strings.Join(titles, "") != "" {
		t.Errorf("titles %q", titles)
	}
}

// countedConn runs done once when closed.
type countedConn struct {
	net.Conn
	once sync.Once
	done func()
}

func (c *countedConn) Close() error {
	c.once.Do(c.done)
	return c.Conn.Close()
}

// At most TitleConcurrency connections at once: twenty silent listeners,
// the connections open together counted at the dialer.
func TestDiscoverTitleConcurrency(t *testing.T) {
	ds := silentServers(t, 20)
	var open, most atomic.Int32
	f := newTitleFetch(me, "/proc")
	f.lim.timeout = 500 * time.Millisecond
	f.dial = func(ctx context.Context, ap netip.AddrPort) (net.Conn, error) {
		c, err := plainDial(ctx, ap)
		if err != nil {
			return nil, err
		}
		n := open.Add(1)
		for {
			m := most.Load()
			if n <= m || most.CompareAndSwap(m, n) {
				break
			}
		}
		return &countedConn{Conn: c, done: func() { open.Add(-1) }}, nil
	}
	f.titles(context.Background(), ds, make([][]Socket, len(ds)))
	if m := most.Load(); m != TitleConcurrency {
		t.Errorf("%d connections at once, want %d", m, TitleConcurrency)
	}
}

// After the answer, the port's row is read again: the title is kept only
// while the listener is still the engine user's alone and the same
// socket (inode) the scan saw.
func TestDiscoverTitleRechecksTheListener(t *testing.T) {
	s := serve(t, answer("200 OK", "<title>mine</title>"))
	ap := fmt.Sprintf("127.0.0.1:%d", s.port())
	scanRoot := t.TempDir()
	writeTables(t, scanRoot, []procRow{{ap, stListen, me, 77}}, nil)
	st, err := ReadTables(scanRoot)
	if err != nil {
		t.Fatal(err)
	}
	_, scanned := findListener(st, netip.MustParseAddrPort(ap))
	for _, c := range []struct {
		name  string
		after []procRow
		want  string
	}{
		{"unchanged", []procRow{{ap, stListen, me, 77}}, "mine"},
		{"another user's now", []procRow{{ap, stListen, other, 77}}, ""},
		{"another socket", []procRow{{ap, stListen, me, 78}}, ""},
		{"shared with another user", []procRow{{ap, stListen, me, 77}, {ap, stListen, other, 79}}, ""},
		{"gone", nil, ""},
	} {
		guardRoot := t.TempDir()
		writeTables(t, guardRoot, c.after, nil)
		f := newTitleFetch(me, guardRoot)
		f.dial = plainDial // the guard's own dial-time check is tested above
		got := f.titles(context.Background(), []Discovered{{Port: s.port(), Addr: loop4}}, [][]Socket{scanned})
		if got[0] != c.want {
			t.Errorf("%s: title %q, want %q", c.name, got[0], c.want)
		}
	}
}

// User-name lookups are bounded: a lookup that blocks (network NSS down)
// leaves the other user's entry with its UID and no name, within the
// budget, never holding the scan.
func TestDiscoverUserLookupBounded(t *testing.T) {
	release := make(chan struct{})
	var calls atomic.Int32
	oldLookup, oldBudget := lookupUser, userLookupBudget
	lookupUser = func(string) (*user.User, error) {
		calls.Add(1)
		<-release
		return nil, fmt.Errorf("released")
	}
	userLookupBudget = 200 * time.Millisecond
	t.Cleanup(func() {
		close(release)
		lookupUser, userLookupBudget = oldLookup, oldBudget
	})
	root := t.TempDir()
	writeTables(t, root, []procRow{
		{"127.0.0.1:7001", stListen, other, 1},
		{"127.0.0.1:7002", stListen, other + 1, 2},
		{"127.0.0.1:7003", stListen, other + 2, 3},
		{"127.0.0.1:7004", stListen, other, 4},
	}, nil)
	type result struct {
		ds  []Discovered
		err error
	}
	done := make(chan result, 1)
	start := time.Now()
	go func() {
		ds, _, err := Discover(context.Background(), DiscoverRequest{EngineUID: me, ProcRoot: root})
		done <- result{ds, err}
	}()
	select {
	case r := <-done:
		if took := time.Since(start); r.err != nil || took > time.Second {
			t.Fatalf("%v after %s", r.err, took)
		}
		for _, d := range r.ds {
			if d.UID == nil || d.User != "" {
				t.Errorf("port %d: %+v, want the UID and no name", d.Port, d)
			}
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a blocked user lookup held the scan")
	}
	// One lookup per UID at most, and none past the budget.
	if n := calls.Load(); n > 3 {
		t.Errorf("%d lookups for 3 users", n)
	}
}
