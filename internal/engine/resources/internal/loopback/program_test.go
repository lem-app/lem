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
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// TestProgramHelper is a program serving a port: this test binary run
// again (startProgram), listening on 127.0.0.1:LEM_PROGRAM_HELPER_PORT
// (0: any). It prints "ready <port>" and exits when its stdin closes. Its
// arguments after "--" name it, so two helpers with different names are
// two programs.
func TestProgramHelper(t *testing.T) {
	p := os.Getenv("LEM_PROGRAM_HELPER_PORT")
	if p == "" {
		t.Skip("helper process")
	}
	l, err := net.Listen("tcp4", "127.0.0.1:"+p)
	if err != nil {
		fmt.Println("bindfail", err)
		os.Exit(1)
	}
	fmt.Println("ready", l.Addr().(*net.TCPAddr).Port)
	go func() { _ = http.Serve(l, http.NotFoundHandler()) }()
	_, _ = io.Copy(io.Discard, os.Stdin)
	os.Exit(0)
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

// startProgram runs the helper named name on port (0: any).
func startProgram(t *testing.T, name string, port uint16) *program {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestProgramHelper$", "--", name)
	cmd.Env = append(os.Environ(), "LEM_PROGRAM_HELPER_PORT="+strconv.Itoa(int(port)))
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

// ADR-0013 §6.3: no request header starting Lem- (any case) reaches the
// app, so nothing a browser sends can pass for an engine's word on who the
// user is; and the engine adds none naming the guest.
func TestLemHeadersStripped(t *testing.T) {
	in := http.Header{}
	for _, k := range []string{"Lem-User", "lem-sub", "LEM-GUEST", "Lem-", "X-App"} {
		in[k] = []string{"v"}
	}
	out := FilterRequestHeaders(in, netip.MustParseAddr("203.0.113.7"))
	for k := range out {
		if strings.HasPrefix(strings.ToLower(k), "lem-") {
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
		if strings.HasPrefix(strings.ToLower(k), "lem-") {
			t.Fatalf("SECURE: %s reached the app end to end", k)
		}
	}
}
