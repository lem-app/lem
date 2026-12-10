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

//go:build darwin

package loopback

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// The live tests read the running kernel's net.inet.tcp.pcblist_n. The
// macOS CI job (.github/workflows/macos.yml) sets LEM_TEST_REQUIRE_LIVE=1,
// which turns every skip below into a failure, and LEM_TEST_FOREIGN_USER
// to a second local user that sudo -n -u can run as.

func requireLive(t *testing.T, format string, args ...any) {
	t.Helper()
	if os.Getenv("LEM_TEST_REQUIRE_LIVE") == "1" {
		t.Fatalf(format, args...)
	}
	t.Skipf(format, args...)
}

// Listeners this process opens are read back from the kernel with this
// process's UID, in the table and at the address FindListener expects.
func TestDarwinLiveOwnListeners(t *testing.T) {
	c := Resolver{}.Capabilities(context.Background())
	if !c.Available {
		t.Fatalf("resolver unavailable on darwin: %+v", c)
	}
	for _, x := range []struct{ network, listen, dial string }{
		{"tcp4", "127.0.0.1:0", "127.0.0.1"},
		{"tcp4", "0.0.0.0:0", "127.0.0.1"},
		{"tcp6", "[::1]:0", "::1"},
		{"tcp", "[::]:0", "127.0.0.1"}, // dual-stack (vflag 0x3)
		{"tcp", "[::]:0", "::1"},
	} {
		l := listen(t, x.network, x.listen)
		ap := netip.AddrPortFrom(netip.MustParseAddr(x.dial), port(l))
		tb, err := ReadTables("/proc")
		if err != nil {
			t.Fatalf("ReadTables on darwin: %v", err)
		}
		got := FindListener(tb, ap)
		if !got.Found || got.Ambiguous || got.UID != me {
			t.Fatalf("%s %s, dialled as %v: %+v, want uid %d", x.network, x.listen, ap, got, me)
		}
		g := Guard{Target: ap, Pin: resource.ListenerPin{UID: me}}
		if r := reason(dial(g, ap.String())); r != "connected" {
			t.Fatalf("%s %s: guarded dial to %v: %s", x.network, x.listen, ap, r)
		}
		t.Logf("pcblist_n: %s listener %s read back as uid %d (%d tcp, %d tcp6 rows); guarded dial to %v connected",
			x.network, l.Addr(), got.UID, len(tb.TCP), len(tb.TCP6), ap)
	}
}

// TestDarwinForeignListenerHelper is the foreign listener: this test
// binary, run as another user with sudo -n -u (startForeign). It listens
// on LEM_HELPER_LISTEN, port LEM_HELPER_PORT (0: any), with SO_REUSEPORT
// when LEM_HELPER_REUSEPORT is 1, prints "ready <port>" (or "bindfail
// <error>"), then "accept" for each connection, and exits when its stdin
// closes. With LEM_HELPER_BINDLOOP set it also loops bind() on its
// listener (bindLoop).
func TestDarwinForeignListenerHelper(t *testing.T) {
	host := os.Getenv("LEM_HELPER_LISTEN")
	if host == "" {
		t.Skip("helper process")
	}
	port := os.Getenv("LEM_HELPER_PORT")
	if port == "" {
		port = "0"
	}
	l, err := listenShape(host, port, os.Getenv("LEM_HELPER_REUSEPORT") == "1")
	if err != nil {
		fmt.Println("bindfail", err)
		os.Exit(1)
	}
	fmt.Println("ready", l.Addr().(*net.TCPAddr).Port)
	if mode := os.Getenv("LEM_HELPER_BINDLOOP"); mode != "" {
		for range 2 {
			go bindLoop(l, mode)
		}
	}
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); os.Exit(0) }()
	for {
		c, err := l.Accept()
		if err != nil {
			os.Exit(1)
		}
		fmt.Println("accept")
		_ = c.Close()
	}
}

// bindLoop calls bind() on the bound listener l until the process exits.
// Each call fails (EINVAL), but XNU's tcp6_usr_bind first sets l's
// inp_vflag to 0x2 (mode "v6": [::1]:0) or 0x1 (mode "v4":
// [::ffff:127.0.0.1]:0), then waits for the PCB table lock, which the
// pcblist_n sysctl holds for its whole read, and only then restores it
// (review of PR #308, S2-pre).
func bindLoop(l net.Listener, mode string) {
	sa := &unix.SockaddrInet6{Addr: netip.MustParseAddr("::1").As16()}
	if mode == "v4" {
		sa.Addr = netip.MustParseAddr("::ffff:127.0.0.1").As16()
	}
	rc, err := l.(*net.TCPListener).SyscallConn()
	if err != nil {
		return
	}
	_ = rc.Control(func(fd uintptr) {
		for {
			_ = unix.Bind(int(fd), sa)
		}
	})
}

// listenShape listens on host ("127.0.0.1", "0.0.0.0", "::" dual-stack,
// "::1") and port, optionally with SO_REUSEPORT.
func listenShape(host, port string, reuse bool) (net.Listener, error) {
	network, addr := "tcp4", net.JoinHostPort(host, port)
	switch host {
	case "::":
		network = "tcp" // dual-stack
	case "::1":
		network = "tcp6"
	case "v6only::":
		network, addr = "tcp6", net.JoinHostPort("::", port) // Go sets IPV6_V6ONLY for tcp6
	}
	lc := net.ListenConfig{}
	if reuse {
		lc.Control = func(_, _ string, c syscall.RawConn) error {
			var serr error
			if err := c.Control(func(fd uintptr) { serr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_REUSEPORT, 1) }); err != nil {
				return err
			}
			return serr
		}
	}
	return lc.Listen(context.Background(), network, addr)
}

// helperBinary is a copy of this test binary that another user can run:
// the go test build directory is private to this user.
func helperBinary(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "lem-foreign-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	b, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "loopback.test")
	if err := os.WriteFile(bin, b, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

type foreignListener struct {
	port    uint16
	accepts chan struct{}
}

// startForeign starts the helper as user, with env (NAME=value) added to
// its environment. A bind the kernel refused is returned as bindErr, with
// a nil listener.
func startForeign(t *testing.T, bin, user, host string, port uint16, reuse bool, env ...string) (f *foreignListener, bindErr string) {
	t.Helper()
	r := "0"
	if reuse {
		r = "1"
	}
	args := append([]string{"-n", "-u", user, "/usr/bin/env", "LEM_HELPER_LISTEN=" + host,
		"LEM_HELPER_PORT=" + strconv.Itoa(int(port)), "LEM_HELPER_REUSEPORT=" + r}, env...)
	cmd := exec.Command("sudo", append(args, bin, "-test.run=^TestDarwinForeignListenerHelper$", "-test.count=1")...)
	cmd.Dir = "/"
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("sudo -u %s: %v", user, err)
	}
	t.Cleanup(func() {
		_ = stdin.Close()
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
		}
	})
	sc := bufio.NewScanner(stdout)
	ready := make(chan string, 1)
	f = &foreignListener{accepts: make(chan struct{}, 16)}
	go func() {
		for sc.Scan() {
			if line := sc.Text(); strings.HasPrefix(line, "ready ") || strings.HasPrefix(line, "bindfail ") {
				ready <- line
			} else if line == "accept" {
				f.accepts <- struct{}{}
			}
		}
		close(ready)
	}()
	select {
	case line, ok := <-ready:
		if e, bad := strings.CutPrefix(line, "bindfail "); bad {
			return nil, e
		}
		n, err := strconv.ParseUint(strings.TrimPrefix(line, "ready "), 10, 16)
		if !ok || err != nil {
			t.Fatalf("foreign listener on %s did not start (%q)", host, line)
		}
		f.port = uint16(n)
	case <-time.After(20 * time.Second):
		t.Fatalf("foreign listener on %s: no ready line", host)
	}
	return f, ""
}

func lookupUID(t *testing.T, user string) uint32 {
	t.Helper()
	out, err := exec.Command("/usr/bin/id", "-u", user).Output()
	if err != nil {
		t.Fatalf("id -u %s: %v", user, err)
	}
	n, err := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 32)
	if err != nil {
		t.Fatal(err)
	}
	return uint32(n)
}

// SECURE (ADR-0004 §4.2 on darwin, ADR-0008 §6.6): another local user
// listens on the app's port, in each shape a listener can take. The
// kernel's table names that user, the dial is refused foreign_listener
// before connect (the listener sees no connection), the probe reports
// foreign_listener, and app.create refuses to pin it.
func TestSECUREDarwinForeignListener(t *testing.T) {
	user := os.Getenv("LEM_TEST_FOREIGN_USER")
	if user == "" {
		requireLive(t, "LEM_TEST_FOREIGN_USER is not set")
	}
	if err := exec.Command("sudo", "-n", "-u", user, "/usr/bin/true").Run(); err != nil {
		requireLive(t, "sudo -n -u %s: %v", user, err)
	}
	uid := lookupUID(t, user)
	bin := helperBinary(t)
	if uid == me {
		t.Fatalf("LEM_TEST_FOREIGN_USER %s is this test's own uid %d", user, me)
	}
	for _, x := range []struct{ host, dial string }{
		{"127.0.0.1", "127.0.0.1"}, // exact
		{"0.0.0.0", "127.0.0.1"},   // v4 wildcard
		{"::", "127.0.0.1"},        // dual-stack [::] serving 127.0.0.1
		{"::", "::1"},              // v6 wildcard
		{"::1", "::1"},             // exact v6
	} {
		f, bindErr := startForeign(t, bin, user, x.host, 0, false)
		if f == nil {
			t.Fatalf("foreign listener on %s: %s", x.host, bindErr)
		}
		ap := netip.AddrPortFrom(netip.MustParseAddr(x.dial), f.port)
		tb, err := ReadTables("/proc")
		if err != nil {
			t.Fatalf("SECURE: no listener table, so no decision: %v", err)
		}
		if l := FindListener(tb, ap); !l.Found || l.UID != uid {
			t.Fatalf("SECURE: %s listener of %s (uid %d), dialled as %v: table says %+v", x.host, user, uid, ap, l)
		}
		g := Guard{Target: ap, Pin: resource.ListenerPin{UID: me}}
		if r := reason(dial(g, ap.String())); r != ReasonForeign {
			t.Fatalf("SECURE: dial to %v held by uid %d with pin uid %d: %s, want %s", ap, uid, me, r, ReasonForeign)
		}
		if p := g.Probe(context.Background()); p != resource.AppForeignListener {
			t.Fatalf("SECURE: probe of %v: %v", ap, p)
		}
		none := Guard{Target: ap, Pin: resource.ListenerPin{None: true}}
		if r := reason(dial(none, ap.String())); r != ReasonForeign {
			t.Fatalf("SECURE: none pin, dial to %v held by uid %d: %s", ap, uid, r)
		}
		// Every guarded dial was refused before connect.
		select {
		case <-f.accepts:
			t.Fatalf("SECURE: the foreign listener on %v accepted a guarded connection", ap)
		case <-time.After(200 * time.Millisecond):
		}
		// app.create's own reachability connect is unguarded by design (no
		// byte is sent), so it comes after the accept check.
		addr := ap.Addr()
		_, _, err = Choose(context.Background(), CreateRequest{Port: f.port, Addr: &addr}, me, "")
		var re *resource.Error
		if !errors.As(err, &re) || re.Code != resource.ErrForeignListener || re.Listener == nil || re.Listener.UID != uid {
			t.Fatalf("SECURE: app.create on %v held by uid %d: %v", ap, uid, err)
		}
		t.Logf("SECURE: %s listener of %s (uid %d) on port %d: pcblist_n names uid %d; guarded dial to %v refused %s with 0 accepts; probe %s; app.create refused %s (listener uid %d, user %q)",
			x.host, user, uid, f.port, uid, ap, ReasonForeign, resource.AppForeignListener, re.Code, re.Listener.UID, re.Listener.User)
	}
}

// The table is read in full, and unprivileged: the test does not run as
// root, and root's own listeners (launchd's, sshd's when enabled) are in it
// with uid 0 whenever there are any.
func TestDarwinLiveTableIsUnprivileged(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Fatal("run the darwin tests as an ordinary user")
	}
	tb, err := ReadTables("/proc")
	if err != nil {
		t.Fatal(err)
	}
	owners := map[uint32]int{}
	for _, s := range append(append([]Socket(nil), tb.TCP...), tb.TCP6...) {
		owners[s.UID]++
	}
	t.Logf("pcblist_n read as uid %d: %d tcp and %d tcp6 rows, rows per owner uid %v", me, len(tb.TCP), len(tb.TCP6), owners)
	if len(owners) < 2 {
		requireLive(t, "only one owner in the table (%v): cannot show other users' rows are visible", owners)
	}
}

// SECURE (review macos-runtime-1 N2): on darwin, unlike Linux, another
// user may join a wildcard listener that set SO_REUSEPORT (XNU's
// in_pcbbind allows it for two wildcard binds), and the kernel then hands
// connections to either. The table must list both PCBs, so the lookup is
// ambiguous and the dial is refused before connect.
func TestSECUREDarwinReusePortJoin(t *testing.T) {
	user := os.Getenv("LEM_TEST_FOREIGN_USER")
	if user == "" {
		requireLive(t, "LEM_TEST_FOREIGN_USER is not set")
	}
	uid := lookupUID(t, user)
	bin := helperBinary(t)
	for _, x := range []struct{ host, dial string }{
		{"0.0.0.0", "127.0.0.1"},
		{"::", "127.0.0.1"},
		{"::", "::1"},
	} {
		own, err := listenShape(x.host, "0", true)
		if err != nil {
			t.Fatalf("own SO_REUSEPORT listener on %s: %v", x.host, err)
		}
		var ownAccepts atomic.Int32
		go func() {
			for {
				c, err := own.Accept()
				if err != nil {
					return
				}
				ownAccepts.Add(1)
				_ = c.Close()
			}
		}()
		port := uint16(own.Addr().(*net.TCPAddr).Port)
		f, bindErr := startForeign(t, bin, user, x.host, port, true)
		if f == nil {
			_ = own.Close()
			if strings.Contains(bindErr, "address already in use") {
				t.Logf("SECURE: the kernel refused uid %d joining uid %d's SO_REUSEPORT %s:%d: %s", uid, me, x.host, port, bindErr)
				continue
			}
			t.Fatalf("foreign SO_REUSEPORT join of %s:%d: %s", x.host, port, bindErr)
		}
		ap := netip.AddrPortFrom(netip.MustParseAddr(x.dial), port)
		tb, err := ReadTables("/proc")
		if err != nil {
			t.Fatal(err)
		}
		var owners []uint32
		for _, s := range append(append([]Socket(nil), tb.TCP...), tb.TCP6...) {
			if s.Port == port && s.State == stListen {
				owners = append(owners, s.UID)
			}
		}
		l := FindListener(tb, ap)
		if !l.Found || !l.Ambiguous {
			t.Fatalf("SECURE: %s:%d shared by uid %d and %d (rows %v), dialled as %v: %+v, want ambiguous", x.host, port, me, uid, owners, ap, l)
		}
		g := Guard{Target: ap, Pin: resource.ListenerPin{UID: me}}
		if r := reason(dial(g, ap.String())); r != ReasonForeign {
			t.Fatalf("SECURE: dial to %v shared with uid %d: %s, want %s", ap, uid, r, ReasonForeign)
		}
		select {
		case <-f.accepts:
			t.Fatalf("SECURE: the foreign listener on %v accepted a guarded connection", ap)
		case <-time.After(200 * time.Millisecond):
		}
		_ = own.Close()
		if n := ownAccepts.Load(); n != 0 {
			t.Fatalf("SECURE: a refused dial reached the own listener (%d accepts)", n)
		}
		t.Logf("SECURE: uid %d joined uid %d's SO_REUSEPORT %s:%d; pcblist_n LISTEN rows on the port: uids %v; lookup %+v; guarded dial to %v refused %s with 0 accepts",
			uid, me, x.host, port, owners, l, ap, ReasonForeign)
	}
}

// N3: the reader grows its buffer on ENOMEM: started far too small, it
// still returns the whole table.
func TestDarwinPcblistBufferGrows(t *testing.T) {
	small, err := readPcblist(64)
	if err != nil {
		t.Fatal(err)
	}
	st, err := ParsePcblist(small)
	if err != nil {
		t.Fatalf("grown buffer: %v", err)
	}
	full, err := readPcblist(0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParsePcblist(full); err != nil {
		t.Fatal(err)
	}
	t.Logf("pcblist_n from a 64-byte start: grew to read %d bytes, %d tcp and %d tcp6 rows (from the kernel's estimate: %d bytes)",
		len(small), len(st.TCP), len(st.TCP6), len(full))
}

// V1 (review macos-runtime-1), live: another user binds a v6-only [::]:P
// beside this user's 0.0.0.0:P (XNU allows it: in6_pcbbind skips the
// v4-mapped conflict for IPV6_V6ONLY). The table marks the row v6-only,
// the lookup is not ambiguous, and the guarded dial reaches this user's
// listener, never the other's.
func TestDarwinForeignV6OnlyBesideOwnIPv4(t *testing.T) {
	user := os.Getenv("LEM_TEST_FOREIGN_USER")
	if user == "" {
		requireLive(t, "LEM_TEST_FOREIGN_USER is not set")
	}
	uid := lookupUID(t, user)
	bin := helperBinary(t)
	own := listen(t, "tcp4", "0.0.0.0:0")
	p := port(own)
	f, bindErr := startForeign(t, bin, user, "v6only::", p, false)
	if f == nil {
		if strings.Contains(bindErr, "address already in use") {
			t.Logf("V1: the kernel refused uid %d a v6-only [::]:%d beside uid %d's 0.0.0.0:%d: %s", uid, p, me, p, bindErr)
			return
		}
		t.Fatalf("foreign v6-only [::]:%d: %s", p, bindErr)
	}
	tb, err := ReadTables("/proc")
	if err != nil {
		t.Fatal(err)
	}
	var row *Socket
	for i, s := range tb.TCP6 {
		if s.Port == p && s.State == stListen && s.UID == uid {
			row = &tb.TCP6[i]
		}
	}
	if row == nil || !row.V6Only {
		t.Fatalf("V1: uid %d's v6-only [::]:%d in the table: %+v", uid, p, row)
	}
	ap := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), p)
	l := FindListener(tb, ap)
	if !l.Found || l.Ambiguous || l.UID != me {
		t.Fatalf("V1: %v with uid %d's v6-only [::] beside: %+v", ap, uid, l)
	}
	g := Guard{Target: ap, Pin: resource.ListenerPin{UID: me}}
	if r := reason(dial(g, ap.String())); r != "connected" {
		t.Fatalf("V1: guarded dial to %v: %s", ap, r)
	}
	select {
	case <-f.accepts:
		t.Fatal("V1: the IPv4 dial reached the v6-only listener")
	case <-time.After(200 * time.Millisecond):
	}
	t.Logf("V1: uid %d's v6-only [::]:%d (V6Only %v) beside uid %d's 0.0.0.0:%d: lookup %+v; guarded dial to %v connected, own accepts %d, foreign 0",
		uid, p, row.V6Only, me, p, l, ap, own.n.Load())
}

// SECURE (review of PR #308, S2-pre), live: lemforeign joins this user's
// SO_REUSEPORT dual-stack [::]:P with its own dual-stack [::]:P and loops
// bind() on it (bindLoop), so that its row may read as v6-only (0x2, out
// of a 127.0.0.1 dial's levels) or as a tcp 0.0.0.0 (0x1, out of a ::1
// dial's). Each table read must still leave the dial ambiguous, every
// guarded dial must be refused, and neither listener may see a
// connection. How many reads caught the flip is logged: the kernel's
// side is a race, so a run that caught none shows only that the guard
// held, not the flip itself.
func TestSECUREDarwinForeignVflagFlip(t *testing.T) {
	user := os.Getenv("LEM_TEST_FOREIGN_USER")
	if user == "" {
		requireLive(t, "LEM_TEST_FOREIGN_USER is not set")
	}
	uid := lookupUID(t, user)
	bin := helperBinary(t)
	for _, x := range []struct{ mode, dial string }{{"v6", "127.0.0.1"}, {"v4", "::1"}} {
		// A subtest each, so that its helper (two threads in a bind loop)
		// is stopped before the next starts.
		t.Run(x.mode, func(t *testing.T) { flipOnce(t, bin, user, uid, x.mode, x.dial) })
	}
}

// flipOnce is one shape of TestSECUREDarwinForeignVflagFlip: mode is
// the helper's bind loop, addr the address dialled.
func flipOnce(t *testing.T, bin, user string, uid uint32, mode, addr string) {
	const reads, dials = 2000, 200
	own, err := listenShape("::", "0", true)
	if err != nil {
		t.Fatalf("own SO_REUSEPORT listener on [::]: %v", err)
	}
	var ownAccepts atomic.Int32
	go func() {
		for {
			c, err := own.Accept()
			if err != nil {
				return
			}
			ownAccepts.Add(1)
			_ = c.Close()
		}
	}()
	port := uint16(own.Addr().(*net.TCPAddr).Port)
	f, bindErr := startForeign(t, bin, user, "::", port, true, "LEM_HELPER_BINDLOOP="+mode)
	if f == nil {
		_ = own.Close()
		if strings.Contains(bindErr, "address already in use") {
			t.Logf("SECURE: the kernel refused uid %d joining uid %d's SO_REUSEPORT [::]:%d: %s", uid, me, port, bindErr)
			return
		}
		t.Fatalf("foreign SO_REUSEPORT join of [::]:%d: %s", port, bindErr)
	}
	// XNU copies the newest PCBs first: listeners opened now put the
	// foreign item later in each read, after its bind has blocked.
	for range 64 {
		listen(t, "tcp4", "127.0.0.1:0")
	}
	ap := netip.AddrPortFrom(netip.MustParseAddr(addr), port)
	flipped, allowed := 0, 0
	var allowedAs Listener
	for range reads {
		tb, err := ReadTables("/proc")
		if err != nil {
			t.Fatal(err)
		}
		for _, s := range tb.TCP6 {
			if s.Port == port && s.UID == uid && s.State == stListen && s.V6Only {
				flipped++
			}
		}
		for _, s := range tb.TCP {
			if s.Port == port && s.UID == uid && s.State == stListen {
				flipped++
			}
		}
		if l := FindListener(tb, ap); !l.Found || !l.Ambiguous {
			allowed++
			allowedAs = l
		}
	}
	g := Guard{Target: ap, Pin: resource.ListenerPin{UID: me}}
	refused := 0
	for range dials {
		if reason(dial(g, ap.String())) == ReasonForeign {
			refused++
		}
	}
	foreignAccepts := 0
drain:
	for {
		select {
		case <-f.accepts:
			foreignAccepts++
		case <-time.After(200 * time.Millisecond):
			break drain
		}
	}
	_ = own.Close()
	t.Logf("SECURE: uid %d's [::]:%d joined by uid %d's, bind loop %q: %d of %d reads caught its row flipped; %d reads left %v unambiguous (last %+v); %d of %d guarded dials refused %s; accepts: own %d, foreign %d",
		me, port, uid, mode, flipped, reads, allowed, ap, allowedAs, refused, dials, ReasonForeign, ownAccepts.Load(), foreignAccepts)
	if allowed != 0 || refused != dials || foreignAccepts != 0 || ownAccepts.Load() != 0 {
		t.Fatalf("SECURE: a flipped foreign row let a dial to %v through: %d reads unambiguous, %d of %d dials refused, foreign accepts %d, own accepts %d",
			ap, allowed, refused, dials, foreignAccepts, ownAccepts.Load())
	}
}
