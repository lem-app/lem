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
	"testing"
	"time"

	"github.com/lem-app/lem/internal/agent/resources/resource"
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
// on LEM_HELPER_LISTEN, prints "ready <port>", then "accept" for each
// connection, and exits when its stdin closes.
func TestDarwinForeignListenerHelper(t *testing.T) {
	host := os.Getenv("LEM_HELPER_LISTEN")
	if host == "" {
		t.Skip("helper process")
	}
	network, addr := "tcp4", host+":0"
	switch host {
	case "::":
		network, addr = "tcp", "[::]:0" // dual-stack
	case "::1":
		network, addr = "tcp6", "[::1]:0"
	}
	l, err := net.Listen(network, addr)
	if err != nil {
		fmt.Println("listen:", err)
		os.Exit(1)
	}
	fmt.Println("ready", l.Addr().(*net.TCPAddr).Port)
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

func startForeign(t *testing.T, bin, user, host string) *foreignListener {
	t.Helper()
	cmd := exec.Command("sudo", "-n", "-u", user, "/usr/bin/env", "LEM_HELPER_LISTEN="+host,
		bin, "-test.run=^TestDarwinForeignListenerHelper$", "-test.count=1")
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
	f := &foreignListener{accepts: make(chan struct{}, 16)}
	go func() {
		for sc.Scan() {
			if line := sc.Text(); strings.HasPrefix(line, "ready ") {
				ready <- strings.TrimPrefix(line, "ready ")
			} else if line == "accept" {
				f.accepts <- struct{}{}
			}
		}
		close(ready)
	}()
	select {
	case p, ok := <-ready:
		n, err := strconv.ParseUint(p, 10, 16)
		if !ok || err != nil {
			t.Fatalf("foreign listener on %s did not start (%q)", host, p)
		}
		f.port = uint16(n)
	case <-time.After(20 * time.Second):
		t.Fatalf("foreign listener on %s: no ready line", host)
	}
	return f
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
		f := startForeign(t, bin, user, x.host)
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
