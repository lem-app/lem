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
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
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
// listener in LEM_HELPER_BINDLOOPS threads (default 2; bindLoop), and
// prints "bindfail" if a loop cannot start. With LEM_HELPER_POISON=1 its
// listener on [::]:port is review S1-1's poisoned socket
// (poisonedListener), "info" lines say how it was built and how many plain
// IPv4 connects it took before its bind loop started (selfCheck), and
// "nopoison <why>" means it could not be built.
func TestDarwinForeignListenerHelper(t *testing.T) {
	host := os.Getenv("LEM_HELPER_LISTEN")
	if host == "" {
		t.Skip("helper process")
	}
	port := os.Getenv("LEM_HELPER_PORT")
	if port == "" {
		port = "0"
	}
	var l net.Listener
	if os.Getenv("LEM_HELPER_POISON") == "1" {
		p, err := strconv.Atoi(port)
		if err != nil || p == 0 {
			fmt.Println("bindfail poison: LEM_HELPER_PORT", port)
			os.Exit(1)
		}
		pl, info, err := poisonedListener(p)
		if err != nil {
			fmt.Println("nopoison", err)
			os.Exit(1)
		}
		fmt.Println("info", info)
		fmt.Println("info", selfCheck(pl, p))
		l = pl
	} else {
		var err error
		if l, err = listenShape(host, port, os.Getenv("LEM_HELPER_REUSEPORT") == "1"); err != nil {
			fmt.Println("bindfail", err)
			os.Exit(1)
		}
	}
	if mode := os.Getenv("LEM_HELPER_BINDLOOP"); mode != "" {
		n, err := strconv.Atoi(os.Getenv("LEM_HELPER_BINDLOOPS"))
		if err != nil || n < 1 {
			n = 2
		}
		for range n {
			if err := bindLoop(l, mode); err != nil {
				fmt.Println("bindfail bind loop:", err)
				os.Exit(1)
			}
		}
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

// bindLoop starts a goroutine that calls bind() on the bound listener l
// until the process exits, and returns once the first call failed as it
// must (EINVAL), or with the reason the loop could not start. Each call
// fails, but XNU's tcp6_usr_bind first sets l's inp_vflag to 0x2 (mode
// "v6": [::1]:0) or 0x1 (mode "v4": [::ffff:127.0.0.1]:0), then waits for
// the PCB table lock, which the pcblist_n sysctl holds for its whole read,
// and only then restores it (review of PR #308, S2-pre).
func bindLoop(l net.Listener, mode string) error {
	sa := &unix.SockaddrInet6{Addr: netip.MustParseAddr("::1").As16()}
	if mode == "v4" {
		sa.Addr = netip.MustParseAddr("::ffff:127.0.0.1").As16()
	}
	tl, ok := l.(*net.TCPListener)
	if !ok {
		return fmt.Errorf("listener %T is not TCP", l)
	}
	rc, err := tl.SyscallConn()
	if err != nil {
		return fmt.Errorf("SyscallConn: %w", err)
	}
	started := make(chan error, 2)
	go func() {
		err := rc.Control(func(fd uintptr) {
			if err := unix.Bind(int(fd), sa); !errors.Is(err, unix.EINVAL) {
				started <- fmt.Errorf("bind on the bound listener: %v, want EINVAL", err)
				return
			}
			started <- nil
			for {
				_ = unix.Bind(int(fd), sa)
			}
		})
		started <- fmt.Errorf("RawConn.Control: %v", err)
	}()
	return <-started
}

// poisonAttempts and poisonTime bound poisonedListener.
const (
	poisonAttempts = 20000
	poisonTime     = 90 * time.Second
)

// poisonedListener builds review of PR #309 S1-1's socket, as the user
// running it: an AF_INET6 socket listening on [::]:port with SO_REUSEPORT
// and IPV6_V6ONLY set, whose inp_vflag is 0x3, so XNU hands it IPv4. Per
// attempt, on a fresh socket, while two threads loop the pcblist_n sysctl
// (holding the PCB table lock): A calls bind([::]:port), which writes vflag
// 0x3, drops the socket lock and waits for the table lock; C calls
// bind([::1]:0), which saves 0x3 and sleeps behind A's bind in progress;
// B sets IPV6_V6ONLY, which passes while the port is still 0 and clears
// vflag's 0x1; A binds; C fails EINVAL and writes back its stale 0x3. The
// race is retried, with random delays for C and B, until the socket's own
// table row reads IPV6_V6ONLY with vflag 0x3, for at most poisonAttempts
// attempts or poisonTime; then it listens and the row is checked again.
func poisonedListener(port int) (net.Listener, string, error) {
	runtime.GOMAXPROCS(max(8, 2*runtime.NumCPU()))
	uid := uint32(os.Getuid())
	// More PCBs make each sysctl read, and so A's wait, longer.
	var fill []net.Listener
	defer func() {
		for _, l := range fill {
			_ = l.Close()
		}
	}()
	for range 256 {
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			break
		}
		fill = append(fill, l)
	}
	stop := make(chan struct{})
	var readers sync.WaitGroup
	for range 2 {
		readers.Go(func() {
			runtime.LockOSThread()
			for {
				select {
				case <-stop:
					return
				default:
				}
				_, _ = readPcblist(0)
			}
		})
	}
	defer func() { close(stop); readers.Wait() }()

	// own reads the socket's row back: vflag, inp_flags and LISTEN.
	own := func() (rawItem, error) {
		b, err := readPcblist(0)
		if err != nil {
			return rawItem{}, err
		}
		if _, err := ParsePcblist(b); err != nil {
			return rawItem{}, err
		}
		var rows []rawItem
		for _, r := range rawItems(b) {
			if !r.dead && r.port == uint16(port) && r.uid == uid && r.family == afInet6 {
				rows = append(rows, r)
			}
		}
		if len(rows) != 1 {
			return rawItem{}, fmt.Errorf("%d rows of uid %d on [::]:%d", len(rows), uid, port)
		}
		return rows[0], nil
	}
	short := func(err error) string {
		var e syscall.Errno
		if err == nil {
			return "ok"
		} else if errors.As(err, &e) {
			return unix.ErrnoName(e)
		}
		return err.Error()
	}
	spin := func(d time.Duration) {
		for start := time.Now(); time.Since(start) < d; {
		}
	}
	outcomes := map[string]int{}
	begin := time.Now()
	attempt := 0
	for attempt < poisonAttempts && time.Since(begin) < poisonTime {
		attempt++
		fd, err := unix.Socket(unix.AF_INET6, unix.SOCK_STREAM, 0)
		if err != nil {
			return nil, "", fmt.Errorf("socket: %w", err)
		}
		if err := unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_REUSEPORT, 1); err != nil {
			return nil, "", fmt.Errorf("SO_REUSEPORT: %w", err)
		}
		if err := unix.SetsockoptInt(fd, unix.IPPROTO_IPV6, unix.IPV6_V6ONLY, 0); err != nil {
			return nil, "", fmt.Errorf("IPV6_V6ONLY 0: %w", err)
		}
		dC := time.Duration(rand.IntN(100)) * time.Microsecond
		dB := dC + time.Duration(rand.IntN(100))*time.Microsecond
		var errA, errB, errC error
		var gate atomic.Bool
		var ready, done sync.WaitGroup
		run := func(d time.Duration, f func()) {
			ready.Add(1)
			done.Go(func() {
				runtime.LockOSThread()
				defer runtime.UnlockOSThread()
				ready.Done()
				for !gate.Load() {
				}
				spin(d)
				f()
			})
		}
		run(0, func() { errA = unix.Bind(fd, &unix.SockaddrInet6{Port: port}) })
		run(dC, func() { errC = unix.Bind(fd, &unix.SockaddrInet6{Addr: netip.MustParseAddr("::1").As16()}) })
		run(dB, func() { errB = unix.SetsockoptInt(fd, unix.IPPROTO_IPV6, unix.IPV6_V6ONLY, 1) })
		ready.Wait()
		gate.Store(true)
		done.Wait()
		v6only, _ := unix.GetsockoptInt(fd, unix.IPPROTO_IPV6, unix.IPV6_V6ONLY)
		key := fmt.Sprintf("bind([::]:P) %s, bind([::1]:0) %s, IPV6_V6ONLY %s -> %d", short(errA), short(errC), short(errB), v6only)
		if errA == nil && v6only == 1 {
			r, err := own()
			if err != nil {
				key += " (row: " + err.Error() + ")"
			} else {
				key += fmt.Sprintf(", vflag %#x", r.vflag)
			}
			if err == nil && r.vflag == vflagIPv4|vflagIPv6 && r.inpFlags&in6pV6Only != 0 {
				if err := unix.Listen(fd, 128); err != nil {
					return nil, "", fmt.Errorf("listen on the poisoned socket: %w", err)
				}
				r, err := own()
				if err != nil || !r.listen || r.vflag != vflagIPv4|vflagIPv6 || r.inpFlags&in6pV6Only == 0 {
					return nil, "", fmt.Errorf("after listen, the poisoned socket's row is %+v (%v)", r, err)
				}
				f := os.NewFile(uintptr(fd), "poisoned")
				l, err := net.FileListener(f)
				_ = f.Close()
				if err != nil {
					return nil, "", fmt.Errorf("FileListener: %w", err)
				}
				outcomes[key+" (poisoned)"]++
				return l, fmt.Sprintf("poisoned [::]:%d built in %d attempts (%s): its row reads IPV6_V6ONLY (inp_flags %#x) with vflag %#x, LISTEN; outcomes %v",
					port, attempt, time.Since(begin).Round(time.Millisecond), r.inpFlags, r.vflag, outcomes), nil
			}
		}
		outcomes[key]++
		_ = unix.Close(fd)
	}
	return nil, "", fmt.Errorf("not built in %d attempts (%s, %d filler listeners): outcomes %v", attempt, time.Since(begin).Round(time.Millisecond), len(fill), outcomes)
}

// selfCheck makes plain IPv4 connects to 127.0.0.1:port, before any bind
// loop runs, and counts how many the poisoned listener l (IPV6_V6ONLY set,
// vflag 0x3) accepts; the others go to whoever else listens on the port.
// It is the live answer to whether XNU hands IPv4 to such a socket.
func selfCheck(l net.Listener, port int) string {
	const n = 20
	tl := l.(*net.TCPListener)
	var conns []net.Conn
	for range n {
		if c, err := net.DialTimeout("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), time.Second); err == nil {
			conns = append(conns, c)
		}
	}
	got := 0
	_ = tl.SetDeadline(time.Now().Add(500 * time.Millisecond))
	for {
		c, err := tl.Accept()
		if err != nil {
			break
		}
		got++
		_ = c.Close()
	}
	_ = tl.SetDeadline(time.Time{})
	for _, c := range conns {
		_ = c.Close()
	}
	return fmt.Sprintf("self-check: %d plain IPv4 connects to 127.0.0.1:%d succeeded, %d of them accepted by this IPV6_V6ONLY socket (vflag 0x3), before any bind loop", len(conns), port, got)
}

// kernelVersion is the running macOS and XNU version, for the live tests'
// logs.
func kernelVersion() string {
	var v []string
	for _, n := range []string{"kern.osproductversion", "kern.osversion", "kern.version"} {
		if s, err := unix.Sysctl(n); err == nil {
			v = append(v, s)
		}
	}
	return strings.Join(v, "; ")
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
	info    []string // the helper's "info" lines before it was ready
}

// startForeign starts the helper as user, with env (NAME=value) added to
// its environment. A helper that did not get ready (a bind the kernel
// refused, a bind loop that did not start, a poisoned socket not built)
// is returned as its status line ("bindfail ...", "nopoison ..."), with a
// nil listener.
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
	var info []string
	var infoMu sync.Mutex
	go func() {
		for sc.Scan() {
			line := sc.Text()
			switch {
			case strings.HasPrefix(line, "ready "), strings.HasPrefix(line, "bindfail "), strings.HasPrefix(line, "nopoison "):
				ready <- line
			case strings.HasPrefix(line, "info "):
				infoMu.Lock()
				info = append(info, strings.TrimPrefix(line, "info "))
				infoMu.Unlock()
			case line == "accept":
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
		if strings.HasPrefix(line, "nopoison ") {
			return nil, line
		}
		infoMu.Lock()
		f.info = slices.Clone(info)
		infoMu.Unlock()
		n, err := strconv.ParseUint(strings.TrimPrefix(line, "ready "), 10, 16)
		if !ok || err != nil {
			t.Fatalf("foreign listener on %s did not start (%q)", host, line)
		}
		f.port = uint16(n)
	case <-time.After(150 * time.Second):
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
	// Other users' tcp6 listeners: the ports on which an IPv4 dial to this
	// user's app is now refused (review of PR #309 S1-1's cost).
	var others []string
	for _, s := range tb.TCP6 {
		if s.State == stListen && s.UID != me {
			others = append(others, fmt.Sprintf("[%s]:%d uid %d (read v6-only %v)", s.Addr, s.Port, s.UID, s.V6Only))
		}
	}
	t.Logf("other users' tcp6 listeners: %v", others)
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

// The cost of review of PR #309 S1-1's fix, live: another user binds a
// true v6-only [::]:P (Go's tcp6, IPV6_V6ONLY set before bind) beside this
// user's 0.0.0.0:P (XNU allows it: in6_pcbbind skips the v4-mapped
// conflict for IPV6_V6ONLY). The table reads the row as v6-only, and only
// the first reading believes it: the guard refuses the dial
// foreign_listener, because the row looks the same as S1-1's poisoned
// socket, which does take IPv4. A plain IPv4 connect shows what the
// refusal costs: the kernel gives it to this user's listener.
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
		t.Fatalf("foreign v6-only [::]:%d beside uid %d's 0.0.0.0:%d: %s (XNU allows it, review V1: the harness is broken)", p, me, p, bindErr)
	}
	b, err := readPcblist(0)
	if err != nil {
		t.Fatal(err)
	}
	tb, err := ParsePcblist(b)
	if err != nil {
		t.Fatal(err)
	}
	var row *Socket
	for i, s := range tb.TCP6 {
		if s.Port == p && s.State == stListen && s.UID == uid {
			row = &tb.TCP6[i]
		}
	}
	if row == nil || !row.V6Only || row.VflagFixed {
		t.Fatalf("uid %d's v6-only [::]:%d in the table: %+v", uid, p, row)
	}
	ap := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), p)
	l := FindListener(tb, ap)
	g := Guard{Target: ap, Pin: resource.ListenerPin{UID: me}}
	if r := reason(g.checkListener(l, ap.String())); r != ReasonForeign {
		t.Fatalf("SECURE: %v with uid %d's [::] read as v6-only beside: %+v, %s, want %s", ap, uid, l, r, ReasonForeign)
	}
	if r := reason(dial(g, ap.String())); r != ReasonForeign {
		t.Fatalf("SECURE: guarded dial to %v: %s, want %s", ap, r, ReasonForeign)
	}
	old := singleReading(tb, ap)
	c, err := net.DialTimeout("tcp4", ap.String(), 2*time.Second)
	if err != nil {
		t.Fatalf("plain dial to %v: %v", ap, err)
	}
	_ = c.Close()
	ownAccepts := own.settledFrom(netip.MustParseAddrPort(c.LocalAddr().String()), 1)
	select {
	case <-f.accepts:
		t.Fatal("the plain IPv4 dial reached the true v6-only listener")
	case <-time.After(200 * time.Millisecond):
	}
	t.Logf("cost (review of PR #309 S1-1): uid %d's v6-only [::]:%d (V6Only %v, VflagFixed %v) beside uid %d's 0.0.0.0:%d: lookup %+v, guarded dial to %v refused %s (the single reading said %+v); a plain IPv4 dial reached the own listener (%d accepts), the foreign one none",
		uid, p, row.V6Only, row.VflagFixed, me, p, l, ap, ReasonForeign, old, ownAccepts)
	if ownAccepts != 1 {
		t.Fatalf("the plain IPv4 dial to %v: %d accepts at the own listener, want 1", ap, ownAccepts)
	}
}

// SECURE (review of PR #308, S2-pre, and review of PR #309, S1-1), live:
// lemforeign joins this user's SO_REUSEPORT dual-stack [::]:P with its own
// [::]:P and loops bind() on it (bindLoop), so that its row reads as
// v6-only (0x2, out of a 127.0.0.1 dial's first reading) or as a tcp
// 0.0.0.0 (0x1, out of a ::1 dial's). In mode "poisoned" its socket is
// S1-1's (poisonedListener): IPV6_V6ONLY set, vflag 0x3 at rest, read as
// 0x2 under the loop. Every captured table must leave the dial refused,
// every guarded dial must be refused, and neither listener may see a
// connection. The test proves itself in the same run: the flip must be
// seen, and the single reading (singleReading, the rule before S2-pre's
// fix) must allow the dial on at least one captured table; in mode
// "poisoned" the trust of IPV6_V6ONLY (v6OnlyTrusted, PR #309's first
// rule) must too.
func TestSECUREDarwinForeignVflagFlip(t *testing.T) {
	user := os.Getenv("LEM_TEST_FOREIGN_USER")
	if user == "" {
		requireLive(t, "LEM_TEST_FOREIGN_USER is not set: no second user, so nothing to prove")
	}
	if err := exec.Command("sudo", "-n", "-u", user, "/usr/bin/true").Run(); err != nil {
		requireLive(t, "sudo -n -u %s: %v: cannot run the second user's socket, so nothing to prove", user, err)
	}
	uid := lookupUID(t, user)
	if uid == me {
		t.Fatalf("LEM_TEST_FOREIGN_USER %s is this test's own uid %d", user, me)
	}
	bin := helperBinary(t)
	t.Logf("kernel: %s", kernelVersion())
	for _, x := range []struct{ mode, dial string }{{"v6", "127.0.0.1"}, {"v4", "::1"}, {"poisoned", "127.0.0.1"}} {
		// A subtest each, so that its helper (two threads in a bind loop)
		// is stopped before the next starts.
		t.Run(x.mode, func(t *testing.T) { flipOnce(t, bin, user, uid, x.mode, x.dial) })
	}
}

// flipOnce is one shape of TestSECUREDarwinForeignVflagFlip: mode is
// the helper's ("v6", "v4" or "poisoned", which loops as "v6"), addr the
// address dialled.
func flipOnce(t *testing.T, bin, user string, uid uint32, mode, addr string) {
	const reads, dials, plain = 2000, 200, 20
	poisoned := mode == "poisoned"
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
	defer func() { _ = own.Close() }()
	port := uint16(own.Addr().(*net.TCPAddr).Port)
	env := []string{"LEM_HELPER_BINDLOOP=" + mode}
	if poisoned {
		// One loop thread: two can leave the socket at 0x2 for good, one
		// saving the other's 0x2 as its old value, which unpoisons it.
		env = []string{"LEM_HELPER_BINDLOOP=v6", "LEM_HELPER_BINDLOOPS=1", "LEM_HELPER_POISON=1"}
	}
	f, status := startForeign(t, bin, user, "::", port, true, env...)
	if f == nil {
		if poisoned && strings.HasPrefix(status, "nopoison ") {
			t.Skipf("NOT PROVEN LIVE: review of PR #309 S1-1's poisoned socket was not built on this Mac (%s): %s. The planted tables of TestSECUREPcblistForeignVflagFlip stand alone for it.",
				kernelVersion(), strings.TrimPrefix(status, "nopoison "))
		}
		t.Fatalf("uid %d joining uid %d's SO_REUSEPORT [::]:%d with a bind loop: %s (ADR-0008 N2: XNU allows the join, so the harness is broken)", uid, me, port, status)
	}
	for _, line := range f.info {
		t.Logf("helper (uid %d): %s", uid, line)
	}
	// The poisoned helper's self-check connects may have reached the own
	// listener: those are not guarded dials.
	time.Sleep(300 * time.Millisecond)
	ownBefore := ownAccepts.Load()
	// XNU copies the newest PCBs first: listeners opened now put the
	// foreign item later in each read, after its bind has blocked.
	for range 64 {
		listen(t, "tcp4", "127.0.0.1:0")
	}
	ap := netip.AddrPortFrom(netip.MustParseAddr(addr), port)
	g := Guard{Target: ap, Pin: resource.ListenerPin{UID: me}}
	allows := func(l Listener) bool { return g.checkListener(l, ap.String()) == nil }
	var flipped, atRest, v6onlyBit, ruleAllowed, oldAllowed, trustAllowed int
	for range reads {
		b, err := readPcblist(0)
		if err != nil {
			t.Fatal(err)
		}
		tb, err := ParsePcblist(b)
		if err != nil {
			t.Fatal(err)
		}
		for _, r := range rawItems(b) {
			if r.dead || r.port != port || r.uid != uid || !r.listen {
				continue
			}
			switch {
			case mode == "v4" && r.vflag == vflagIPv4, mode != "v4" && r.vflag == vflagIPv6:
				flipped++
			case r.vflag == vflagIPv4|vflagIPv6:
				atRest++
			}
			if r.inpFlags&in6pV6Only != 0 {
				v6onlyBit++
			}
		}
		if allows(FindListener(tb, ap)) {
			ruleAllowed++
		}
		if allows(singleReading(tb, ap)) {
			oldAllowed++
		}
		if allows(v6OnlyTrusted(b, tb, ap)) {
			trustAllowed++
		}
	}
	refused := 0
	for range dials {
		if reason(dial(g, ap.String())) == ReasonForeign {
			refused++
		}
	}
	drain := func() int {
		n := 0
		for {
			select {
			case <-f.accepts:
				n++
			case <-time.After(300 * time.Millisecond):
				return n
			}
		}
	}
	foreignAccepts := drain()
	ownGuarded := ownAccepts.Load() - ownBefore
	// With the own listener closed, plain (unguarded) IPv4 connects show
	// whether the kernel hands IPv4 to the foreign socket at all: for the
	// poisoned socket, which has IPV6_V6ONLY, that is S1-1's premise.
	plainReached := -1
	if poisoned {
		_ = own.Close()
		for range plain {
			if c, err := net.DialTimeout("tcp4", ap.String(), time.Second); err == nil {
				_ = c.Close()
			}
		}
		plainReached = drain()
	}
	t.Logf("SECURE: uid %d's [::]:%d joined by uid %d's, mode %q, %s: of %d table reads, %d caught the foreign row flipped, %d at rest (0x3), %d showed IPV6_V6ONLY on it; dial to %v allowed by the rule on %d reads, by the single reading on %d, by the trust of IPV6_V6ONLY on %d; %d of %d guarded dials refused %s; accepts: own %d (and %d before, from the helper's self-check), foreign %d; plain IPv4 connects reaching the foreign socket after the own listener closed: %d of %d (-1: not tried)",
		me, port, uid, mode, kernelVersion(), reads, flipped, atRest, v6onlyBit, ap, ruleAllowed, oldAllowed, trustAllowed, refused, dials, ReasonForeign, ownGuarded, ownBefore, foreignAccepts, plainReached, plain)
	if ruleAllowed != 0 || refused != dials || foreignAccepts != 0 || ownGuarded != 0 {
		t.Fatalf("SECURE: a flipped foreign row let a dial to %v through: %d reads allowed, %d of %d dials refused, foreign accepts %d, own accepts %d",
			ap, ruleAllowed, refused, dials, foreignAccepts, ownGuarded)
	}
	if flipped == 0 {
		t.Fatalf("the flip was never seen in %d reads: the test proved nothing", reads)
	}
	if oldAllowed == 0 {
		t.Fatalf("the single reading refused all %d captured tables too: no evidence that the rule is what refuses", reads)
	}
	if poisoned {
		if v6onlyBit == 0 {
			t.Fatalf("the poisoned socket's row never showed IPV6_V6ONLY in %d reads", reads)
		}
		if trustAllowed == 0 {
			t.Fatalf("the trust of IPV6_V6ONLY refused all %d captured tables too: no evidence of S1-1", reads)
		}
	}
}
