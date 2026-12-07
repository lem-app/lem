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
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// TestProgramHelper is a program serving a port: this test binary run
// again (startProgram), listening on 127.0.0.1:LEM_PROGRAM_HELPER_PORT
// (0: any). It prints "ready <port>" and exits when its stdin closes. Its
// arguments after "--" name it, so two helpers with different names are
// two programs. LEM_PROGRAM_HELPER_MODE:
//
//   - "" : one listener;
//   - "reuseport": one listener with SO_REUSEPORT, so another program can
//     bind the same port beside it;
//   - "prefork": a master with two SO_REUSEPORT listeners on the port, and
//     a worker (another program: its arguments differ) it starts, which
//     inherits both and accepts every connection on them.
//   - "worker": that worker (LEM_PROGRAM_HELPER_PORT is then the count of
//     inherited listeners, fds 3 on).
func TestProgramHelper(t *testing.T) {
	p := os.Getenv("LEM_PROGRAM_HELPER_PORT")
	if p == "" {
		t.Skip("helper process")
	}
	mode := os.Getenv("LEM_PROGRAM_HELPER_MODE")
	fail := func(err error) {
		fmt.Println("fail", err)
		os.Exit(1)
	}
	if mode == "worker" {
		n, _ := strconv.Atoi(p)
		for i := 0; i < n; i++ {
			l, err := net.FileListener(os.NewFile(uintptr(3+i), "listener"))
			if err != nil {
				fail(err)
			}
			go func() { _ = http.Serve(l, http.NotFoundHandler()) }()
		}
		fmt.Println("ready 0")
		_, _ = io.Copy(io.Discard, os.Stdin)
		os.Exit(0)
	}
	lc := net.ListenConfig{}
	if mode != "" {
		lc.Control = reusePort
	}
	l, err := lc.Listen(context.Background(), "tcp4", "127.0.0.1:"+p)
	if err != nil {
		fail(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	if mode != "prefork" {
		fmt.Println("ready", port)
		go func() { _ = http.Serve(l, http.NotFoundHandler()) }()
		_, _ = io.Copy(io.Discard, os.Stdin)
		os.Exit(0)
	}
	l2, err := lc.Listen(context.Background(), "tcp4", "127.0.0.1:"+strconv.Itoa(port))
	if err != nil {
		fail(err)
	}
	var files []*os.File
	for _, x := range []net.Listener{l, l2} {
		f, err := x.(*net.TCPListener).File()
		if err != nil {
			fail(err)
		}
		files = append(files, f)
	}
	w := exec.Command(selfExe(), "-test.run=^TestProgramHelper$", "--", "worker")
	w.Env = append(os.Environ(), "LEM_PROGRAM_HELPER_PORT=2", "LEM_PROGRAM_HELPER_MODE=worker")
	w.ExtraFiles = files
	win, _ := w.StdinPipe()
	wout, _ := w.StdoutPipe()
	if err := w.Start(); err != nil {
		fail(err)
	}
	if line, err := bufio.NewReader(wout).ReadString('\n'); err != nil || !strings.HasPrefix(line, "ready") {
		fail(fmt.Errorf("worker: %q %v", line, err))
	}
	fmt.Println("ready", port)
	_, _ = io.Copy(io.Discard, os.Stdin)
	_ = win.Close()
	_ = w.Wait()
	os.Exit(0)
}

// reusePort sets SO_REUSEPORT on a listener before it binds.
func reusePort(_, _ string, c syscall.RawConn) error {
	var serr error
	if err := c.Control(func(fd uintptr) {
		serr = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, unix.SO_REUSEPORT, 1)
	}); err != nil {
		return err
	}
	return serr
}

// selfExe is this test binary's absolute path, so a helper can run in
// another working directory.
func selfExe() string {
	p, err := os.Executable()
	if err != nil {
		p, _ = filepath.Abs(os.Args[0])
	}
	return p
}

// program is one running helper.
type program struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
	port  uint16
}

func (p *program) stop() {
	_ = p.stdin.Close()
	_ = p.cmd.Wait()
}

// helperOpts is how a helper is run: its working directory ("" : the
// test's) and its mode (TestProgramHelper).
type helperOpts struct {
	dir, mode string
}

// startProgram runs the helper named name on port (0: any).
func startProgram(t *testing.T, name string, port uint16) *program {
	return startProgramWith(t, name, port, helperOpts{})
}

func startProgramWith(t *testing.T, name string, port uint16, o helperOpts) *program {
	t.Helper()
	cmd := exec.Command(selfExe(), "-test.run=^TestProgramHelper$", "--", name)
	cmd.Dir = o.dir
	cmd.Env = append(os.Environ(), "LEM_PROGRAM_HELPER_PORT="+strconv.Itoa(int(port)), "LEM_PROGRAM_HELPER_MODE="+o.mode)
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	p := &program{cmd: cmd, stdin: in}
	t.Cleanup(p.stop)
	line, err := bufio.NewReader(out).ReadString('\n')
	if err != nil || !strings.HasPrefix(line, "ready ") {
		t.Fatalf("helper %s: %q %v", name, line, err)
	}
	n, _ := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(line, "ready ")))
	p.port = uint16(n)
	return p
}

// digestOf resolves the program serving 127.0.0.1:port now.
func digestOf(t *testing.T, port uint16) ([32]byte, string, error) {
	t.Helper()
	tb, err := ReadTables("/proc")
	if err != nil {
		t.Fatal(err)
	}
	l, rows := ListenerRows(tb, netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port))
	if !l.Found || l.UID != me {
		t.Fatalf("no listener of ours on %d: %+v", port, l)
	}
	d, err := ProgramDigest(tb, "/proc", me, rows)
	return d, SocketKey(tb, rows), err
}

// SA-07: the program that serves a port is told apart from another one on
// the same port, and the same program, restarted, is the same (ADR-0013
// §5.2); a restart is a new listening socket (SocketKey), so a cache keyed
// by it resolves again.
func TestProgramDigestTellsProgramsApart(t *testing.T) {
	a := startProgram(t, "django", 0)
	da, ka, err := digestOf(t, a.port)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if again, _, err := digestOf(t, a.port); err != nil || again != da {
		t.Fatalf("the same process resolved to another program: %v", err)
	}
	a.stop()
	a2 := startProgram(t, "django", a.port)
	d2, k2, err := digestOf(t, a2.port)
	if err != nil || d2 != da {
		t.Fatalf("SECURE: the same program, restarted, is another: %v", err)
	}
	if k2 == ka {
		t.Fatal("a restart kept the listening socket's key: a cache would not resolve again")
	}
	a2.stop()
	b := startProgram(t, "http.server", a.port)
	db, _, err := digestOf(t, b.port)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if db == da {
		t.Fatal("SECURE: another program on the shared port has the pinned program's digest")
	}
}

// Review S2-1: the working directory is part of the program. The same
// command started in two projects (`npm run dev`, `python manage.py
// runserver 8000`) is two programs; in the same directory, one.
func TestProgramDigestSeesTheWorkingDirectory(t *testing.T) {
	d1, d2 := t.TempDir(), t.TempDir()
	a := startProgramWith(t, "runserver", 0, helperOpts{dir: d1})
	b := startProgramWith(t, "runserver", 0, helperOpts{dir: d2})
	c := startProgramWith(t, "runserver", 0, helperOpts{dir: d1})
	da, _, err := digestOf(t, a.port)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	db, _, err := digestOf(t, b.port)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	dc, _, err := digestOf(t, c.port)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if da == db {
		t.Fatal("SECURE: the same command in another directory has the pinned program's digest")
	}
	if da != dc {
		t.Fatal("the same command in the same directory is another program")
	}
}

// Review S2-2: with SO_REUSEPORT the kernel spreads connections over every
// listening socket on the port, so a second program bound beside the
// pinned one makes the port's program one that cannot be told; the same
// program alone, and a prefork master holding every socket (its worker,
// another program, accepting on them), resolve.
func TestProgramDigestReusePort(t *testing.T) {
	a := startProgramWith(t, "app", 0, helperOpts{mode: "reuseport"})
	da, _, err := digestOf(t, a.port)
	if err != nil {
		t.Fatalf("resolve alone: %v", err)
	}
	b := startProgramWith(t, "other", a.port, helperOpts{mode: "reuseport"})
	if _, _, err := digestOf(t, a.port); !errors.Is(err, ErrNoProgram) {
		t.Fatalf("SECURE: another program listening beside the pinned one: %v", err)
	}
	b.stop()
	if d, _, err := digestOf(t, a.port); err != nil || d != da {
		t.Fatalf("the co-listener gone: %v", err)
	}
	a.stop()

	m := startProgramWith(t, "master", 0, helperOpts{mode: "prefork"})
	tb, err := ReadTables("/proc")
	if err != nil {
		t.Fatal(err)
	}
	if _, rows := ListenerRows(tb, netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), m.port)); len(rows) != 2 {
		t.Fatalf("precondition: %d listening sockets, want 2", len(rows))
	}
	dm, km, err := digestOf(t, m.port)
	if err != nil {
		t.Fatalf("SECURE (availability): a prefork master holding every socket: %v", err)
	}
	// The worker accepts every connection: the program is still the
	// master's (darwin: so_last_pid is not moved by an accept).
	for i := 0; i < 5; i++ {
		resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/", m.port))
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
	}
	if d, k, err := digestOf(t, m.port); err != nil || d != dm || k != km {
		t.Fatalf("after the worker's accepts: %v (same digest %v, key %q then %q)", err, d == dm, km, k)
	}
	if tb, _ := ReadTables("/proc"); tb.Darwin {
		// What so_last_pid shows (the PR's darwin note): it follows the
		// process that last waited on the socket, not its holder.
		_, rows := ListenerRows(tb, netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), m.port))
		for _, r := range rows {
			t.Logf("darwin: so_last_pid %d so_e_pid %d; the master is %d", r.PID, r.EPID, m.cmd.Process.Pid)
		}
	}
}

// Review round 2, N3: a darwin key is the listening socket's own handle
// (xso_so) and generation (inp_gencnt). The processes that wait on the
// socket (so_last_pid, which a prefork server's workers move) do not make
// it another key; a handle the kernel hands to a new socket (another
// generation) is another key; a row without a handle never matches a
// cached resolve.
func TestSocketKeyDarwinHandle(t *testing.T) {
	tb := Tables{Darwin: true}
	a := []Socket{{Handle: 0xabc, Gen: 7, PID: 100, EPID: 100, UID: me, Port: 1}}
	polled := []Socket{{Handle: 0xabc, Gen: 7, PID: 101, EPID: 100, UID: me, Port: 1}}
	if SocketKey(tb, a) != SocketKey(tb, polled) {
		t.Fatal("a worker's poll (so_last_pid) made the listening socket another key")
	}
	reused := []Socket{{Handle: 0xabc, Gen: 8, PID: 100, EPID: 100, UID: me, Port: 1}}
	if SocketKey(tb, a) == SocketKey(tb, reused) {
		t.Fatal("SECURE: a socket handle reused by a new socket kept the old socket's key")
	}
	none := []Socket{{PID: 100, EPID: 100, UID: me, Port: 1}}
	if SocketKey(tb, none) == SocketKey(tb, none) {
		t.Fatal("SECURE: a darwin row without a socket handle matched itself")
	}
}

// Review round 2, N3: darwin tells a row's socket by its handle and
// generation, so rows naming a live socket's handle with another
// generation (a handle the kernel reused) or another handle are not that
// socket, and the resolve fails.
func TestProgramDigestSocketHandle(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("socket handles are darwin's")
	}
	l := listen(t, "tcp4", "127.0.0.1:0")
	tb, err := ReadTables("/proc")
	if err != nil {
		t.Fatal(err)
	}
	_, rows := ListenerRows(tb, netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port(l)))
	if len(rows) != 1 || rows[0].Handle == 0 || rows[0].Gen == 0 {
		t.Fatalf("precondition: rows %+v", rows)
	}
	if _, err := ProgramDigest(tb, "/proc", me, rows); err != nil {
		t.Fatalf("resolve: %v", err)
	}
	gen := []Socket{rows[0]}
	gen[0].Gen++
	if _, err := ProgramDigest(tb, "/proc", me, gen); !errors.Is(err, ErrNoProgram) {
		t.Fatalf("SECURE: a socket of another generation was the row's: %v", err)
	}
	other := []Socket{rows[0]}
	other[0].Handle ^= 0x10
	if _, err := ProgramDigest(tb, "/proc", me, other); !errors.Is(err, ErrNoProgram) {
		t.Fatalf("SECURE: another socket handle resolved: %v", err)
	}
}

// Review round 2, N4: an AF_INET6 socket bound to ::ffff:127.0.0.1 serves
// 127.0.0.1 (darwin lists it in its IPv4 table, Linux in tcp6); its
// program is told like any other's, here this test's own.
func TestProgramDigestMappedListener(t *testing.T) {
	fd, err := unix.Socket(unix.AF_INET6, unix.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = unix.Close(fd) })
	if err := unix.SetsockoptInt(fd, unix.IPPROTO_IPV6, unix.IPV6_V6ONLY, 0); err != nil {
		t.Fatal(err)
	}
	if err := unix.Bind(fd, &unix.SockaddrInet6{Addr: netip.MustParseAddr("::ffff:127.0.0.1").As16()}); err != nil {
		t.Fatal(err)
	}
	if err := unix.Listen(fd, 8); err != nil {
		t.Fatal(err)
	}
	sa, err := unix.Getsockname(fd)
	if err != nil {
		t.Fatal(err)
	}
	d, _, err := digestOf(t, uint16(sa.(*unix.SockaddrInet6).Port))
	if err != nil {
		t.Fatalf("SECURE (availability): a v4-mapped AF_INET6 listener: %v", err)
	}
	if d != programDigest(selfIdentity(t)) {
		t.Fatal("a v4-mapped AF_INET6 listener resolved to another program than its holder")
	}
}

// Review round 2: a program whose working directory was removed (a
// project directory deleted while its server runs) is the same program on
// Linux, which trims the " (deleted)" its cwd link gains, as for exe. On
// darwin the vnode keeps its path or has none, and none fails closed:
// either way never another program's digest.
func TestProgramDigestDeletedWorkingDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	a := startProgramWith(t, "runserver", 0, helperOpts{dir: dir})
	before, _, err := digestOf(t, a.port)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	after, _, err := digestOf(t, a.port)
	switch {
	case err == nil && after == before:
	case runtime.GOOS == "darwin" && errors.Is(err, ErrNoProgram):
		t.Logf("darwin: a removed working directory fails closed: %v", err)
	default:
		t.Fatalf("the working directory removed: %v (same digest %v)", err, after == before)
	}
}

// selfIdentity is this process's program as the system reads it.
func selfIdentity(t *testing.T) identity {
	t.Helper()
	var id identity
	var err error
	if runtime.GOOS == "darwin" {
		id, err = pidProgram(int32(os.Getpid()), me)
	} else {
		id, err = readProcProgram(filepath.Join("/proc", strconv.Itoa(os.Getpid())))
	}
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// The identity read for this process: its executable's absolute path, its
// working directory and its arguments, as the system has them.
func TestProgramOfSelf(t *testing.T) {
	id := selfIdentity(t)
	exe, _ := filepath.EvalSymlinks(selfExe())
	gotExe, _ := filepath.EvalSymlinks(id.exe)
	wd, _ := os.Getwd()
	wd, _ = filepath.EvalSymlinks(wd)
	gotWd, _ := filepath.EvalSymlinks(id.cwd)
	if !filepath.IsAbs(id.exe) || gotExe != exe {
		t.Errorf("exe %q, want %q", id.exe, exe)
	}
	if gotWd != wd {
		t.Errorf("cwd %q, want %q", id.cwd, wd)
	}
	if want := strings.Join(os.Args, "\x00") + "\x00"; string(id.args) != want {
		t.Errorf("args %q, want %q", id.args, want)
	}
}

// A resolve that cannot tell is an error, never a digest: a socket no
// process of the user holds, or rows of another user (fail closed).
func TestProgramDigestFailsClosed(t *testing.T) {
	l := listen(t, "tcp4", "127.0.0.1:0")
	tb, err := ReadTables("/proc")
	if err != nil {
		t.Fatal(err)
	}
	_, rows := ListenerRows(tb, netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port(l)))
	if _, err := ProgramDigest(tb, "/proc", me+1, rows); !errors.Is(err, ErrNoProgram) {
		t.Fatalf("SECURE: another user's resolve: %v", err)
	}
	if !tb.Darwin {
		gone := []Socket{{UID: me, Inode: 1 << 62}}
		if _, err := ProgramDigest(tb, "/proc", me, gone); !errors.Is(err, ErrNoProgram) {
			t.Fatalf("SECURE: a socket no process holds resolved: %v", err)
		}
	}
}

// kern.procargs2: argc, the executable's path, padding, the arguments; the
// environment after them is not part of the program.
func TestParseProcargs2(t *testing.T) {
	build := func(argc int32, exe string, pad int, rest string) []byte {
		b := binary.NativeEndian.AppendUint32(nil, uint32(argc))
		b = append(b, exe...)
		b = append(b, make([]byte, 1+pad)...)
		return append(b, rest...)
	}
	exe, args, err := ParseProcargs2(build(2, "/usr/bin/python3", 6, "python3\x00-m\x00HOME=/x\x00"))
	if err != nil || exe != "/usr/bin/python3" || string(args) != "python3\x00-m\x00" {
		t.Fatalf("got %q %q %v", exe, args, err)
	}
	// Review S3-8: an empty argv[0] is an argument, not padding, and the
	// environment after argc arguments is never read: "/x" and its NUL pad
	// to 8 bytes, then argv[0] "" and argv[1] "a".
	_, args, err = ParseProcargs2(build(2, "/x", 5, "\x00a\x00HOME=/x\x00SECRET=y\x00"))
	if strings.Contains(string(args), "=") {
		t.Fatalf("SECURE: the environment was read as arguments: %q", args)
	}
	if err != nil || string(args) != "\x00a\x00" {
		t.Fatalf("an empty argv[0]: %q %v", args, err)
	}
	if _, args, err = ParseProcargs2(build(1, "/abcdefg", 0, "z\x00HOME=/x\x00")); err != nil || string(args) != "z\x00" {
		t.Fatalf("a path that fills its 8 bytes: %q %v", args, err)
	}
	for name, b := range map[string][]byte{
		"short":     {1, 0},
		"no argc":   build(0, "/x", 0, "x\x00"),
		"no exe":    build(1, "", 0, "x\x00"),
		"cut short": build(3, "/x", 0, "a\x00b\x00"),
	} {
		if _, _, err := ParseProcargs2(b); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
}

// Guard.Program is check 4: given the listener's rows it refuses a dial,
// as ReasonProgram, which the resource side reads as the fixed "app
// changed"; nil admits it. It is called only after the UID check passed.
func TestGuardProgramCheck(t *testing.T) {
	l := listen(t, "tcp4", "127.0.0.1:0")
	ap := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port(l))
	var seen []Socket
	g := Guard{Target: ap, Pin: resource.ListenerPin{UID: me}, Program: func(_ Tables, rows []Socket) error {
		seen = rows
		return errors.New("another program")
	}}
	err := dial(g, ap.String())
	if reason(err) != ReasonProgram {
		t.Fatalf("SECURE: a dial the program check refused: %s", reason(err))
	}
	if !resource.IsAppChanged(AsResourceError(err)) {
		t.Fatalf("a program refusal maps to %v", AsResourceError(err))
	}
	if len(seen) == 0 || seen[0].UID != me {
		t.Fatalf("the check was given %+v", seen)
	}
	g.Program = func(Tables, []Socket) error { return nil }
	if r := reason(dial(g, ap.String())); r != "connected" {
		t.Fatalf("an admitted program's dial: %s", r)
	}
	// Another UID's pin is refused before the program is asked.
	called := false
	g = Guard{Target: ap, Pin: resource.ListenerPin{UID: me + 1}, Program: func(Tables, []Socket) error { called = true; return nil }}
	if r := reason(dial(g, ap.String())); r == "connected" || called {
		t.Fatalf("a foreign pin: %s, program asked %v", r, called)
	}
}

// ADR-0013 §6.3: CONNECT, TRACE and TRACK are refused for everyone, in any
// letter case, before anything is dialled.
func TestRefusedMethods(t *testing.T) {
	var hits atomic.Int32
	u, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) { hits.Add(1) })
	for _, m := range []string{"CONNECT", "connect", "TRACE", "Trace", "TRACK", "track"} {
		req, _ := http.NewRequest(m, "http://ignored.example/", nil)
		if _, err := u.RoundTrip(req); resource.CodeOf(err) != resource.ErrInvalidArgument {
			t.Fatalf("SECURE: %s: %v", m, err)
		}
	}
	if n := hits.Load(); n != 0 {
		t.Fatalf("SECURE: %d refused requests reached the app", n)
	}
	if RefusedMethod("GET") || RefusedMethod("POST") || RefusedMethod("OPTIONS") {
		t.Fatal("an ordinary method refused")
	}
}

// Review S3-13: a method-override header (any spelling of its name) that
// names CONNECT, TRACE or TRACK (any case) is refused before anything is
// dialled, as the method itself is; any other override value passes
// untouched.
func TestRefusedMethodOverrides(t *testing.T) {
	var hits atomic.Int32
	var seen atomic.Value
	u, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		seen.Store(r.Header.Get("X-HTTP-Method-Override"))
	})
	for _, h := range [][2]string{
		{"X-HTTP-Method-Override", "CONNECT"}, {"x-http-method", "trace"}, {"X-Method-Override", "Track"},
		{"X_Http_Method_Override", "TRACE"}, {"X-HTTP-Method-Override", "PUT, connect"},
	} {
		req, _ := http.NewRequest("POST", "http://ignored.example/", nil)
		req.Header[h[0]] = []string{h[1]}
		if _, err := u.RoundTrip(req); resource.CodeOf(err) != resource.ErrInvalidArgument {
			t.Fatalf("SECURE: %s: %s: %v", h[0], h[1], err)
		}
	}
	if n := hits.Load(); n != 0 {
		t.Fatalf("SECURE: %d refused overrides reached the app", n)
	}
	req, _ := http.NewRequest("POST", "http://ignored.example/", nil)
	req.Header.Set("X-HTTP-Method-Override", "DELETE")
	resp, err := u.RoundTrip(req)
	if err != nil {
		t.Fatalf("an ordinary override: %v", err)
	}
	_ = resp.Body.Close()
	if hits.Load() != 1 || seen.Load() != "DELETE" {
		t.Fatalf("an ordinary override did not reach the app untouched: %v", seen.Load())
	}
}

// lemHeader reports a header name the Lem- rule covers, in any case and
// with "_" for "-".
func lemHeader(k string) bool {
	return strings.HasPrefix(strings.ReplaceAll(strings.ToLower(k), "_", "-"), "lem-")
}

// ADR-0013 §6.3: no request header starting Lem- (any case) reaches the
// app, so nothing a browser sends can pass for an engine's word on who the
// user is; and the engine adds none naming the guest.
func TestLemHeadersStripped(t *testing.T) {
	in := http.Header{}
	for _, k := range []string{"Lem-User", "lem-sub", "LEM-GUEST", "Lem-", "Lem_Guest", "LeM_gUeSt-x", "X-App"} {
		in[k] = []string{"v"}
	}
	out := FilterRequestHeaders(in, netip.MustParseAddr("203.0.113.7"))
	for k := range out {
		if lemHeader(k) {
			t.Fatalf("SECURE: %s reached the app", k)
		}
	}
	if out.Get("X-App") != "v" {
		t.Fatal("an ordinary header was dropped")
	}
	got := make(chan http.Header, 1)
	u, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) { got <- r.Header.Clone() })
	get(t, u, "/", in)
	for k := range <-got {
		if lemHeader(k) {
			t.Fatalf("SECURE: %s reached the app end to end", k)
		}
	}
}
