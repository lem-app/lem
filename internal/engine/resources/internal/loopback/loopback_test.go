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
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var me = uint32(os.Getuid())

const other = uint32(4242)

// row formats one /proc/net/tcp* row the way the kernel does: each 32-bit
// word of the address in host byte order, %08X.
func row(i int, ap netip.AddrPort, st uint8, uid uint32) string {
	b := ap.Addr().AsSlice()
	var hex string
	for w := 0; w < len(b)/4; w++ {
		hex += fmt.Sprintf("%08X", binary.NativeEndian.Uint32(b[4*w:]))
	}
	rem := strings.Repeat("0", len(hex))
	return fmt.Sprintf("%4d: %s:%04X %s:0000 %02X 00000000:00000000 00:00000000 00000000 %5d        0 1234 1 0000000000000000 100 0 0 10 0",
		i, hex, ap.Port(), rem, st, uid)
}

const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode"

type sock struct {
	ap  string
	st  uint8
	uid uint32
}

func tables(t *testing.T, v4, v6 []sock) Tables {
	t.Helper()
	var tb Tables
	for _, x := range []struct {
		in  []sock
		v6  bool
		out *[]Socket
	}{{v4, false, &tb.TCP}, {v6, true, &tb.TCP6}} {
		lines := []string{header}
		for i, s := range x.in {
			lines = append(lines, row(i, netip.MustParseAddrPort(s.ap), s.st, s.uid))
		}
		got, err := ParseProcNet([]byte(strings.Join(lines, "\n")+"\n"), x.v6)
		if err != nil {
			t.Fatal(err)
		}
		*x.out = got
	}
	return tb
}

// fakeProc writes a proc root with the given tables.
func fakeProc(t *testing.T, v4, v6 []sock) string {
	t.Helper()
	root := t.TempDir()
	_ = os.Mkdir(filepath.Join(root, "net"), 0o700)
	for name, in := range map[string][]sock{"tcp": v4, "tcp6": v6} {
		lines := []string{header}
		for i, s := range in {
			lines = append(lines, row(i, netip.MustParseAddrPort(s.ap), s.st, s.uid))
		}
		if err := os.WriteFile(filepath.Join(root, "net", name), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestParseProcNetKernelSample(t *testing.T) {
	// Two real rows from a little-endian host (127.0.0.1:631, [::1]:631).
	v4 := header + "\n   0: 0100007F:0277 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 22134 1 0000000000000000 100 0 0 10 0\n"
	v6 := header + "\n   0: 00000000000000000000000001000000:0277 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 22133 1 0000000000000000 100 0 0 10 0\n"
	if binary.NativeEndian.Uint16([]byte{1, 0}) != 1 {
		t.Skip("sample rows are little-endian")
	}
	a, err := ParseProcNet([]byte(v4), false)
	if err != nil || len(a) != 1 || a[0].Addr != netip.MustParseAddr("127.0.0.1") || a[0].Port != 631 || a[0].State != stListen {
		t.Fatalf("%+v %v", a, err)
	}
	b, err := ParseProcNet([]byte(v6), true)
	if err != nil || len(b) != 1 || b[0].Addr != netip.MustParseAddr("::1") {
		t.Fatalf("%+v %v", b, err)
	}
	for _, bad := range []string{"", "nonsense\n", header + "\n   0: 0100007F:0277 x 0A a b c 1\n", header + "\n   0: 0100007F 00000000:0000 0A 0 0 0 1\n", header + "\n 0: 0100007F:0277 00000000:0000 0A 0 0 0 -1\n"} {
		if _, err := ParseProcNet([]byte(bad), false); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func FuzzParseProcNet(f *testing.F) {
	f.Add([]byte(header+"\n   0: 0100007F:0277 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 22134 1\n"), false)
	f.Add([]byte(header+"\n   0: 00000000000000000000000001000000:0277 00000000000000000000000000000000:0000 0A 0 0 0 1000 0 1\n"), true)
	f.Fuzz(func(t *testing.T, b []byte, v6 bool) {
		socks, err := ParseProcNet(b, v6)
		if err != nil {
			return
		}
		for _, s := range socks {
			if s.Addr.Is4() == v6 || !s.Addr.IsValid() {
				t.Fatalf("family mismatch: %+v", s)
			}
		}
		FindListener(Tables{TCP: socks, TCP6: socks}, netip.MustParseAddrPort("127.0.0.1:631"))
	})
}

// T18 (row-matching rule): exact beats wildcard beats dual-stack; only
// LISTEN rows on the port count; different UIDs at the winning level are
// ambiguous.
func TestT18FindListener(t *testing.T) {
	a4 := netip.MustParseAddrPort("127.0.0.1:3000")
	a6 := netip.MustParseAddrPort("[::1]:3000")
	cases := []struct {
		name   string
		v4, v6 []sock
		dial   netip.AddrPort
		want   Listener
	}{
		{"none", nil, nil, a4, Listener{}},
		{"exact", []sock{{"127.0.0.1:3000", 0x0A, me}, {"0.0.0.0:3000", 0x0A, other}}, nil, a4, Listener{Found: true, UID: me}},
		{"wildcard v4", []sock{{"0.0.0.0:3000", 0x0A, other}}, []sock{{"[::]:3000", 0x0A, me}}, a4, Listener{Found: true, UID: other}},
		// Linux's lookup follows the levels: another UID's [::] (on Linux it
		// can only be v6-only) never outranks an IPv4 winner (review V1).
		{"exact beside another UID's [::]", []sock{{"127.0.0.1:3000", 0x0A, me}}, []sock{{"[::]:3000", 0x0A, other}}, a4, Listener{Found: true, UID: me}},
		{"wildcard v4 beside another UID's [::]", []sock{{"0.0.0.0:3000", 0x0A, me}}, []sock{{"[::]:3000", 0x0A, other}}, a4, Listener{Found: true, UID: me}},
		// Linux delivers IPv4 to an AF_INET6 socket on ::ffff:0.0.0.0.
		{"::ffff:0.0.0.0 serves 127.0.0.1", nil, []sock{{"[::ffff:0.0.0.0]:3000", 0x0A, other}}, a4, Listener{Found: true, UID: other}},
		{"::ffff:0.0.0.0 beside [::] of another UID", nil, []sock{{"[::ffff:0.0.0.0]:3000", 0x0A, me}, {"[::]:3000", 0x0A, other}}, a4, Listener{Found: true, UID: other, Ambiguous: true}},
		{"dual-stack [::] serves 127.0.0.1", nil, []sock{{"[::]:3000", 0x0A, me}}, a4, Listener{Found: true, UID: me}},
		{"dual-stack, other UID", nil, []sock{{"[::]:3000", 0x0A, other}}, a4, Listener{Found: true, UID: other}},
		{"v4-mapped", nil, []sock{{"[::ffff:127.0.0.1]:3000", 0x0A, other}}, a4, Listener{Found: true, UID: other}},
		{"not LISTEN", []sock{{"127.0.0.1:3000", 0x01, other}}, nil, a4, Listener{}},
		{"other port", []sock{{"127.0.0.1:3001", 0x0A, other}}, nil, a4, Listener{}},
		{"other address", []sock{{"127.0.0.2:3000", 0x0A, other}}, nil, a4, Listener{}},
		{"reuseport ambiguity", []sock{{"127.0.0.1:3000", 0x0A, me}, {"127.0.0.1:3000", 0x0A, other}}, nil, a4, Listener{Found: true, UID: other, Ambiguous: true}},
		{"v6 exact", nil, []sock{{"[::1]:3000", 0x0A, me}, {"[::]:3000", 0x0A, other}}, a6, Listener{Found: true, UID: me}},
		{"v6 never reads tcp", []sock{{"0.0.0.0:3000", 0x0A, other}}, nil, a6, Listener{}},
	}
	for _, c := range cases {
		if got := FindListener(tables(t, c.v4, c.v6), c.dial); got != c.want {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}
}

// SECURE (review macos-runtime-1 N1, V1), darwin tables: for an IPv4
// dial, a listener of another UID at either wildcard level that serves
// IPv4 refuses the dial for the pinned UID, whichever level the pinned
// listener won. Shape of the attack: the victim's AF_INET6 socket on
// [::ffff:0.0.0.0]:P (a tcp row on darwin, level 2) with SO_REUSEPORT,
// joined by another user's dual-stack [::]:P (level 3), which XNU may
// prefer. Another user's [::]:P read as v6-only (inp_vflag 0x2) refuses
// the app too: no darwin row shows a socket is truly v6-only (review of
// PR #309, S1-1), so the second reading counts it, even beside an AF_INET
// listener whose row is VflagFixed. A tcp6 row marked VflagFixed (which
// the parser never makes) is not trusted either.
func TestSECUREDarwinWildcardLevelsShareOneUID(t *testing.T) {
	a4 := "127.0.0.1:3000"
	g := Guard{Pin: resource.ListenerPin{UID: me}}
	darwin := func(v4, v6 []sock, v6only bool) Tables {
		tb := tables(t, v4, v6)
		tb.Darwin = true
		for i := range tb.TCP6 {
			tb.TCP6[i].V6Only, tb.TCP6[i].VflagFixed = v6only, v6only
		}
		for i := range tb.TCP {
			tb.TCP[i].VflagFixed = v6only
		}
		return tb
	}
	for _, c := range []struct {
		name   string
		v4, v6 []sock
	}{
		{"0.0.0.0 pinned, [::] foreign", []sock{{"0.0.0.0:3000", 0x0A, me}}, []sock{{"[::]:3000", 0x0A, other}}},
		{"127.0.0.1 pinned, 0.0.0.0 foreign", []sock{{"127.0.0.1:3000", 0x0A, me}, {"0.0.0.0:3000", 0x0A, other}}, nil},
		{"127.0.0.1 pinned, [::] foreign", []sock{{"127.0.0.1:3000", 0x0A, me}}, []sock{{"[::]:3000", 0x0A, other}}},
		{"0.0.0.0 shared by both", []sock{{"0.0.0.0:3000", 0x0A, me}, {"0.0.0.0:3000", 0x0A, other}}, nil},
	} {
		l := FindListener(darwin(c.v4, c.v6, false), netip.MustParseAddrPort(a4))
		if r := reason(g.checkListener(l, a4)); r != ReasonForeign {
			t.Errorf("SECURE: darwin, %s: pin uid %d, listener %+v: %s, want %s", c.name, me, l, r, ReasonForeign)
		}
	}
	// A foreign [::] read as v6-only beside the pinned IPv4 listener (on
	// Linux, review V1, it is no competitor): the cost of S1-1's fix.
	// Alone, it is found, so a none pin refuses too.
	for _, v4 := range [][]sock{{{"0.0.0.0:3000", 0x0A, me}}, {{"127.0.0.1:3000", 0x0A, me}}} {
		l := FindListener(darwin(v4, []sock{{"[::]:3000", 0x0A, other}}, true), netip.MustParseAddrPort(a4))
		if r := reason(g.checkListener(l, a4)); r != ReasonForeign {
			t.Errorf("SECURE: darwin, %s beside a foreign [::] read as v6-only: %+v, %s", v4[0].ap, l, r)
		}
	}
	none := Guard{Pin: resource.ListenerPin{None: true}}
	if l := FindListener(darwin(nil, []sock{{"[::]:3000", 0x0A, other}}, true), netip.MustParseAddrPort(a4)); reason(none.checkListener(l, a4)) != ReasonForeign {
		t.Errorf("SECURE: darwin: none pin, a foreign [::] read as v6-only alone: %+v", l)
	}
	// The pinned UID alone on every level still passes.
	l := FindListener(darwin([]sock{{"127.0.0.1:3000", 0x0A, me}, {"0.0.0.0:3000", 0x0A, me}}, []sock{{"[::]:3000", 0x0A, me}}, false), netip.MustParseAddrPort(a4))
	if err := g.checkListener(l, a4); err != nil {
		t.Fatalf("one UID on every level: %v", err)
	}
}

// SECURE (review of PR #308, S2-pre; ADR-0008 §15): on darwin a socket's
// owner can hold its inp_vflag flipped for the whole table read, with a
// bind() on the bound socket: XNU's tcp6_usr_bind writes vflag 0x2 (any
// v6 address) or 0x1 (a v4-mapped one), then waits for the table lock the
// pcblist sysctl holds, then restores it. Only an AF_INET socket is
// VflagFixed; an AF_INET6 socket with IPV6_V6ONLY may still take IPv4
// (review of PR #309, S1-1). Every other row may be read in the wrong
// family, so a foreign listener that could take the dial must refuse it in
// whichever family it reads.
func TestSECUREDarwinUntrustedVflag(t *testing.T) {
	type row struct {
		ap    string
		uid   uint32
		fixed bool // VflagFixed
		v6o   bool // V6Only as read (tcp6 rows)
	}
	darwin := func(rows ...row) Tables {
		tb := Tables{Darwin: true}
		for _, r := range rows {
			ap := netip.MustParseAddrPort(r.ap)
			s := Socket{Addr: ap.Addr(), Port: ap.Port(), State: stListen, UID: r.uid, VflagFixed: r.fixed, V6Only: r.v6o}
			if ap.Addr().Is4() {
				tb.TCP = append(tb.TCP, s)
			} else {
				tb.TCP6 = append(tb.TCP6, s)
			}
		}
		return tb
	}
	pin := Guard{Pin: resource.ListenerPin{UID: me}}
	none := Guard{Pin: resource.ListenerPin{None: true}}
	for _, c := range []struct {
		name string
		g    Guard
		dial string
		tb   Tables
	}{
		// The review's shape: this user's dual-stack [::] joined by another
		// user's dual-stack [::] (SO_REUSEPORT), which reads as v6-only (0x2)
		// during its owner's bind([::1]:0). Either may get 127.0.0.1.
		{"[::] beside a foreign [::] read as v6-only", pin, "127.0.0.1:3000",
			darwin(row{"[::]:3000", me, false, false}, row{"[::]:3000", other, false, true})},
		{"0.0.0.0 beside a foreign [::] read as v6-only", pin, "127.0.0.1:3000",
			darwin(row{"0.0.0.0:3000", me, true, false}, row{"[::]:3000", other, false, true})},
		{"none pin, a foreign [::] read as v6-only", none, "127.0.0.1:3000",
			darwin(row{"[::]:3000", other, false, true})},
		// The symmetric flip: bind(::ffff:127.0.0.1:0) makes the foreign
		// dual-stack [::] a tcp 0.0.0.0 row (0x1), out of an IPv6 dial's levels.
		{"[::] beside a foreign [::] read as tcp 0.0.0.0, dialled as ::1", pin, "[::1]:3000",
			darwin(row{"[::]:3000", me, false, false}, row{"0.0.0.0:3000", other, false, false})},
		{"none pin, a foreign [::] read as tcp 0.0.0.0, dialled as ::1", none, "[::1]:3000",
			darwin(row{"0.0.0.0:3000", other, false, false})},
		// A foreign [::1] read as 0x1 is the tcp row 0.0.0.1.
		{"[::] beside a foreign [::1] read as tcp 0.0.0.1", pin, "[::1]:3000",
			darwin(row{"[::]:3000", me, false, false}, row{"0.0.0.1:3000", other, false, false})},
		// An AF_INET6 socket bound to ::ffff:127.0.0.1 holds 127.0.0.1 in the
		// last 4 bytes; read as 0x2 it is the tcp6 row ::127.0.0.1, and XNU
		// would give it 127.0.0.1 before this user's wildcard.
		{"0.0.0.0 beside a foreign mapped 127.0.0.1 read as tcp6", pin, "127.0.0.1:3000",
			darwin(row{"0.0.0.0:3000", me, true, false}, row{"[::7f00:1]:3000", other, false, true})},
		// This user's own dual-stack [::] caught mid-bind reads as v6-only:
		// the second reading finds it, the first does not, and the one dial
		// is refused rather than decided on two different answers.
		{"own [::] read as v6-only", pin, "127.0.0.1:3000",
			darwin(row{"[::]:3000", me, false, true})},
		// S1-1: a foreign [::] read as v6-only beside this user's AF_INET
		// 0.0.0.0, whether a true v6-only socket or a poisoned one that takes
		// IPv4: the table cannot tell them apart. A tcp6 row marked
		// VflagFixed is not trusted either, so the case is refused both ways.
		{"0.0.0.0 beside a foreign [::] read as v6-only, the row VflagFixed", pin, "127.0.0.1:3000",
			darwin(row{"0.0.0.0:3000", me, true, false}, row{"[::]:3000", other, true, true})},
		{"127.0.0.1 beside a foreign [::] read as v6-only, the row VflagFixed", pin, "127.0.0.1:3000",
			darwin(row{"127.0.0.1:3000", me, true, false}, row{"[::]:3000", other, true, true})},
		{"none pin, a foreign [::] read as v6-only, the row VflagFixed", none, "127.0.0.1:3000",
			darwin(row{"[::]:3000", other, true, true})},
	} {
		l := FindListener(c.tb, netip.MustParseAddrPort(c.dial))
		if r := reason(c.g.checkListener(l, c.dial)); r != ReasonForeign {
			t.Errorf("SECURE: darwin, %s: %+v: %s, want %s", c.name, l, r, ReasonForeign)
		}
	}
	// What stays allowed: this user's dual-stack [::] alone, on both
	// families; a foreign AF_INET 0.0.0.0 beside this user's v6-only [::1],
	// for an IPv6 dial; and a foreign v6-only [::1] beside this user's
	// 127.0.0.1 (read as tcp, it is 0.0.0.1, no wildcard).
	for _, c := range []struct {
		name, dial string
		tb         Tables
	}{
		{"own [::]", "127.0.0.1:3000", darwin(row{"[::]:3000", me, false, false})},
		{"own [::]", "[::1]:3000", darwin(row{"[::]:3000", me, false, false})},
		{"own 127.0.0.1, foreign v6-only [::1]", "127.0.0.1:3000",
			darwin(row{"127.0.0.1:3000", me, true, false}, row{"[::1]:3000", other, false, true})},
		{"own v6-only [::1], foreign AF_INET 0.0.0.0", "[::1]:3000",
			darwin(row{"[::1]:3000", me, true, true}, row{"0.0.0.0:3000", other, true, false})},
	} {
		l := FindListener(c.tb, netip.MustParseAddrPort(c.dial))
		if err := pin.checkListener(l, c.dial); err != nil || l.Ambiguous || l.UID != me {
			t.Errorf("darwin, %s, dialled as %s: %+v %v", c.name, c.dial, l, err)
		}
	}
	// Linux tables are read once: a [::] there is never v6-only (V6Only is
	// darwin's), and the levels are Linux's own lookup order.
	lin := Tables{TCP: []Socket{{Addr: any4, Port: 3000, State: stListen, UID: me}}, TCP6: []Socket{{Addr: any6, Port: 3000, State: stListen, UID: other, V6Only: true}}}
	if l := FindListener(lin, netip.MustParseAddrPort("127.0.0.1:3000")); !l.Found || l.Ambiguous || l.UID != me {
		t.Errorf("linux: the darwin rule ran: %+v", l)
	}
}

// The program check (Guard.Program, via ListenerRows) gets the rows of
// both readings of a darwin table when they agree on one UID (review of
// PR #309, S3-4): here the first reading's winner is this user's AF_INET
// 0.0.0.0 alone, and the second reading adds this user's [::] read as
// v6-only, a socket of another program that may take the dial too.
func TestDarwinListenerRowsBothReadings(t *testing.T) {
	tb := Tables{Darwin: true,
		TCP:  []Socket{{Addr: any4, Port: 3000, State: stListen, UID: me, VflagFixed: true, Handle: 1, Gen: 1}},
		TCP6: []Socket{{Addr: any6, Port: 3000, State: stListen, UID: me, V6Only: true, Handle: 2, Gen: 2}},
	}
	l, rows := ListenerRows(tb, netip.MustParseAddrPort("127.0.0.1:3000"))
	if !l.Found || l.Ambiguous || l.UID != me {
		t.Fatalf("one UID: %+v", l)
	}
	var handles []uint64
	for _, s := range rows {
		handles = append(handles, s.Handle)
	}
	if !slices.Contains(handles, 1) || !slices.Contains(handles, 2) {
		t.Errorf("rows for the program check: %+v, want both sockets (handles 1 and 2)", rows)
	}
	// Linux is read once: its rows are the winning level's alone.
	lin := Tables{TCP: tb.TCP, TCP6: tb.TCP6}
	if _, rows := ListenerRows(lin, netip.MustParseAddrPort("127.0.0.1:3000")); len(rows) != 1 || rows[0].Handle != 1 {
		t.Errorf("linux rows: %+v", rows)
	}
}

// V1 (review macos-runtime-1): on Linux any local user can bind a
// v6-only [::]:P beside a running 127.0.0.1:P or 0.0.0.0:P app (no bind
// conflict), and /proc/net/tcp6 shows it as [::]. It must not turn the
// app into foreign_listener: Linux never hands it an IPv4 connection.
func TestLinuxV6OnlyBesideIPv4AppIsAllowed(t *testing.T) {
	a4 := "127.0.0.1:3000"
	g := Guard{Pin: resource.ListenerPin{UID: me}}
	for _, v4 := range [][]sock{{{"127.0.0.1:3000", 0x0A, me}}, {{"0.0.0.0:3000", 0x0A, me}}} {
		tb := tables(t, v4, []sock{{"[::]:3000", 0x0A, other}})
		l := FindListener(tb, netip.MustParseAddrPort(a4))
		if err := g.checkListener(l, a4); err != nil {
			t.Errorf("V1: %s beside another user's [::]: %+v %v", v4[0].ap, l, err)
		}
	}
	// What Linux does refuse is unchanged: a foreign listener that wins.
	l := FindListener(tables(t, nil, []sock{{"[::]:3000", 0x0A, other}}), netip.MustParseAddrPort(a4))
	if r := reason(g.checkListener(l, a4)); r != ReasonForeign {
		t.Errorf("SECURE: another user's [::] alone: %s", r)
	}
	l = FindListener(tables(t, nil, []sock{{"[::ffff:0.0.0.0]:3000", 0x0A, other}}), netip.MustParseAddrPort(a4))
	if r := reason(g.checkListener(l, a4)); r != ReasonForeign {
		t.Errorf("SECURE: another user's [::ffff:0.0.0.0] alone: %s", r)
	}
}

// acceptCounter is a listener that counts accepted connections and keeps
// each one's remote address.
type acceptCounter struct {
	net.Listener
	n       atomic.Int32
	mu      sync.Mutex
	remotes []netip.AddrPort
}

// from counts the accepted connections that came from src. A dual-stack
// listener sees an IPv4 peer as ::ffff:a.b.c.d.
func (a *acceptCounter) from(src netip.AddrPort) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	k := 0
	for _, r := range a.remotes {
		if r.Addr().Unmap() == src.Addr().Unmap() && r.Port() == src.Port() {
			k++
		}
	}
	return k
}

// settledFrom waits until at least want connections from src are accepted
// (5 s at most), then 100 ms more, and returns how many there were: one
// that was coming is counted by then.
func (a *acceptCounter) settledFrom(src netip.AddrPort, want int) int {
	for deadline := time.Now().Add(5 * time.Second); a.from(src) < want && time.Now().Before(deadline); {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	return a.from(src)
}

func listen(t *testing.T, network, addr string) *acceptCounter {
	t.Helper()
	l, err := net.Listen(network, addr)
	if err != nil {
		t.Skipf("listen %s %s: %v", network, addr, err)
	}
	a := &acceptCounter{Listener: l}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			a.mu.Lock()
			a.remotes = append(a.remotes, c.RemoteAddr().(*net.TCPAddr).AddrPort())
			a.mu.Unlock()
			a.n.Add(1)
			_ = c.Close()
		}
	}()
	t.Cleanup(func() { _ = l.Close() })
	return a
}

func port(l net.Listener) uint16 { return uint16(l.Addr().(*net.TCPAddr).Port) }

func dial(g Guard, addr string) error {
	c, err := g.Dialer(time.Second).DialContext(context.Background(), "tcp", addr)
	if err == nil {
		_ = c.Close()
	}
	return err
}

func reason(err error) string {
	var ge *GuardError
	if errors.As(err, &ge) {
		return ge.Reason
	}
	if err == nil {
		return "connected"
	}
	return "other: " + err.Error()
}

// T17: a tampered row naming a non-loopback address is refused at dial
// even with load-time Validate skipped; an in-process port move is refused.
func TestT17DialGuard(t *testing.T) {
	wild := listen(t, "tcp4", "0.0.0.0:0") // reachable on 127.0.0.2 as well
	p := port(wild)
	tampered := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.2"), p)
	g := Guard{Target: tampered, Pin: resource.ListenerPin{UID: me}}
	if r := reason(dial(g, tampered.String())); r != ReasonAddress {
		t.Fatalf("dial to a tampered non-literal address: %s", r)
	}
	g = Guard{Target: netip.MustParseAddrPort("10.0.0.1:80"), Pin: resource.ListenerPin{UID: me}}
	if r := reason(dial(g, "10.0.0.1:80")); r != ReasonAddress {
		t.Fatalf("dial to 10.0.0.1: %s", r)
	}
	if wild.n.Load() != 0 {
		t.Fatal("the tampered address was reached")
	}

	a := listen(t, "tcp4", "127.0.0.1:0")
	b := listen(t, "tcp4", "127.0.0.1:0")
	g = Guard{Target: netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port(a)), Pin: resource.ListenerPin{UID: me}}
	if r := reason(dial(g, fmt.Sprintf("127.0.0.1:%d", port(b)))); r != ReasonTarget {
		t.Fatalf("re-pointed port: %s", r)
	}
	if b.n.Load() != 0 {
		t.Fatal("the re-pointed port was reached")
	}
	if r := reason(dial(g, g.Target.String())); r != "connected" {
		t.Fatalf("the route's own target: %s", r)
	}
}

// T18 (pinned UID): once the pinned dev server stops and another UID
// binds the port, dials are refused before connect and the listener
// records zero accepts. The other UID is simulated with a proc root whose
// table names it, over a real listener.
func TestT18PinnedListenerUID(t *testing.T) {
	l := listen(t, "tcp4", "127.0.0.1:0")
	target := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port(l))
	foreign := fakeProc(t, []sock{{target.String(), 0x0A, other}}, nil)
	g := Guard{Target: target, Pin: resource.ListenerPin{UID: me}, ProcRoot: foreign}
	if r := reason(dial(g, target.String())); r != ReasonForeign {
		t.Fatalf("foreign listener: %s", r)
	}
	if g.Probe(context.Background()) != resource.AppForeignListener {
		t.Fatal("probe should report foreign_listener")
	}
	if l.n.Load() != 0 {
		t.Fatalf("foreign listener accepted %d", l.n.Load())
	}
	// Real tables: our own listener passes.
	g.ProcRoot = ""
	if r := reason(dial(g, target.String())); r != "connected" {
		t.Fatalf("own listener: %s", r)
	}
	// "none" pin: passes with no row, refused once one appears.
	none := Guard{Target: target, Pin: resource.ListenerPin{None: true}, ProcRoot: fakeProc(t, nil, nil)}
	if r := reason(dial(none, target.String())); r != "connected" {
		t.Fatalf("none pin, no row: %s", r)
	}
	none.ProcRoot = fakeProc(t, []sock{{target.String(), 0x0A, me}}, nil)
	if r := reason(dial(none, target.String())); r != ReasonForeign {
		t.Fatalf("none pin, a row appeared: %s", r)
	}
	// A pinned UID with no row at all is refused too (nothing of the
	// owner's is listening; a DNAT target would need the none pin).
	g.ProcRoot = fakeProc(t, nil, nil)
	if r := reason(dial(g, target.String())); r != ReasonNoListen {
		t.Fatalf("pinned UID, no row: %s", r)
	}
}

// guardChecks is what watchedDialer saw of a dial's guard checks.
type guardChecks struct {
	n     atomic.Int32 // Control calls: one per socket the dial opens
	bound atomic.Bool  // a socket had a local port when its check returned
}

// watchedDialer is g's dialer with its guard checks watched: counted, and
// each socket's local port read as the check returns. A socket the check
// connected (or bound) has one; the dialer binds and connects only after.
func watchedDialer(g Guard) (*net.Dialer, *guardChecks) {
	d := g.Dialer(time.Second)
	var w guardChecks
	ctl := d.Control
	d.Control = func(network, address string, c syscall.RawConn) error {
		w.n.Add(1)
		err := ctl(network, address, c)
		_ = c.Control(func(fd uintptr) {
			sa, serr := syscall.Getsockname(int(fd))
			switch a := sa.(type) {
			case *syscall.SockaddrInet4:
				w.bound.Store(serr != nil || a.Port != 0)
			case *syscall.SockaddrInet6:
				w.bound.Store(serr != nil || a.Port != 0)
			default:
				w.bound.Store(true)
			}
		})
		return err
	}
	return d, &w
}

// freeSource is a loopback address and port nothing holds now, for a dial's
// LocalAddr: a connection from it to a test's listener is that dial's.
func freeSource(t *testing.T) netip.AddrPort {
	t.Helper()
	r, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	src := r.Addr().(*net.TCPAddr).AddrPort()
	_ = r.Close()
	return src
}

// T18 (dual-stack): an engine-owned [::]:P listener serves a 127.0.0.1:P
// route; the same socket owned by another UID is refused before connect.
// The listener is the test user's in the real tables, so any process of
// that user in this network namespace may connect to it (`go test ./...`
// runs the discovery tests of other packages beside this one, and their
// title fetch dials every listener of the user): the test counts only the
// connections that come from its own dials' source addresses.
func TestT18DualStack(t *testing.T) {
	l := listen(t, "tcp", "[::]:0")
	target := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port(l))
	tb, err := ReadTables("/proc")
	if err != nil {
		t.Fatal(err)
	}
	if got := FindListener(tb, target); !got.Found || got.UID != me {
		t.Skipf("no dual-stack row for %v (IPv6 disabled?): %+v", target, got)
	}
	g := Guard{Target: target, Pin: resource.ListenerPin{UID: me}}
	// Own listener: one check, one socket, one connection, accepted.
	d, w := watchedDialer(g)
	c, err := d.DialContext(context.Background(), "tcp", target.String())
	if err != nil {
		t.Fatalf("own dual-stack listener: %s", reason(err))
	}
	src := c.LocalAddr().(*net.TCPAddr).AddrPort()
	_ = c.Close()
	if n := l.settledFrom(src, 1); n != 1 || w.n.Load() != 1 {
		t.Fatalf("own dual-stack listener: %d connection(s) accepted from %v, %d guard check(s); want 1 and 1", n, src, w.n.Load())
	}
	// The same socket, another UID's in the tables: refused by the one
	// check, on a socket the check left unconnected, and nothing from this
	// dial's source is ever accepted. The source is fixed (LocalAddr) so
	// that a connect the dialer made anyway is told apart from another
	// process's.
	wildcard := netip.AddrPortFrom(netip.IPv6Unspecified(), port(l))
	g.ProcRoot = fakeProc(t, nil, []sock{{wildcard.String(), 0x0A, other}})
	d, w = watchedDialer(g)
	src = freeSource(t)
	d.LocalAddr = net.TCPAddrFromAddrPort(src)
	c, err = d.DialContext(context.Background(), "tcp", target.String())
	if err == nil {
		_ = c.Close()
	}
	if r := reason(err); r != ReasonForeign || w.n.Load() != 1 {
		t.Fatalf("foreign dual-stack listener: %s after %d guard check(s)", r, w.n.Load())
	}
	if w.bound.Load() {
		t.Fatal("SECURE: the refusing check left its socket bound or connected")
	}
	if n := l.settledFrom(src, 0); n != 0 {
		t.Fatalf("SECURE: foreign dual-stack listener reached: %d connection(s) from the refused dial's source %v", n, src)
	}
}

// T18 (create): another UID's listener fails foreign_listener with that
// UID; resubmitting with listener_uid set to it pins it. Nothing
// listening pins the engine; a connect with no row reports "none".
func TestT18Choose(t *testing.T) {
	ctx := context.Background()
	l := listen(t, "tcp4", "127.0.0.1:0")
	p := port(l)
	ap := fmt.Sprintf("127.0.0.1:%d", p)
	proc := fakeProc(t, []sock{{ap, 0x0A, other}}, nil)
	_, _, err := Choose(ctx, CreateRequest{Port: p}, me, proc)
	var re *resource.Error
	if !errors.As(err, &re) || re.Code != resource.ErrForeignListener || re.Listener == nil || re.Listener.UID != other {
		t.Fatalf("foreign listener: %v", err)
	}
	up, pin, err := Choose(ctx, CreateRequest{Port: p, ListenerUID: &wire.ListenerUID{UID: other}}, me, proc)
	if err != nil || pin.UID != other || up.Addr.String() != ap {
		t.Fatalf("approved: %v %+v %v", up, pin, err)
	}
	if _, _, err := Choose(ctx, CreateRequest{Port: p, ListenerUID: &wire.ListenerUID{UID: 7}}, me, proc); resource.CodeOf(err) != resource.ErrForeignListener {
		t.Fatalf("approval of the wrong UID: %v", err)
	}
	// A connect that succeeds with no row: listener "none", approved by
	// the none pin.
	empty := fakeProc(t, nil, nil)
	_, _, err = Choose(ctx, CreateRequest{Port: p}, me, empty)
	if !errors.As(err, &re) || re.Listener == nil || !re.Listener.None {
		t.Fatalf("no row: %v", err)
	}
	if _, pin, err := Choose(ctx, CreateRequest{Port: p, ListenerUID: &wire.ListenerUID{None: true}}, me, empty); err != nil || !pin.None {
		t.Fatalf("none approved: %+v %v", pin, err)
	}
	// Our own listener is pinned to us; nothing listening pins us too.
	if _, pin, err := Choose(ctx, CreateRequest{Port: p}, me, ""); err != nil || pin.UID != me || pin.None {
		t.Fatalf("own: %+v %v", pin, err)
	}
	_ = l.Close()
	time.Sleep(50 * time.Millisecond)
	up, pin, err = Choose(ctx, CreateRequest{Port: p}, me, "")
	if err != nil || pin.UID != me || up.Addr.Addr() != netip.MustParseAddr("127.0.0.1") {
		t.Fatalf("nothing listening: %+v %+v %v", up, pin, err)
	}
}

func TestChoosePrefersEngineOwnedFamily(t *testing.T) {
	l := listen(t, "tcp6", "[::1]:0")
	p := port(l)
	up, pin, err := Choose(context.Background(), CreateRequest{Port: p}, me, "")
	if err != nil || up.Addr.Addr() != netip.MustParseAddr("::1") || pin.UID != me {
		t.Fatalf("%+v %+v %v", up, pin, err)
	}
}

// upstreamServer is a fixed upstream that records what it receives.
type upstreamServer struct {
	l     *acceptCounter
	reqs  chan *http.Request
	paths chan string
}

func newUpstream(t *testing.T, h http.HandlerFunc) (*Upstream, netip.AddrPort) {
	t.Helper()
	l := listen(t, "tcp4", "127.0.0.1:0")
	_ = l.Listener.Close()
	ln, err := net.Listen("tcp4", l.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	target := netip.MustParseAddrPort(ln.Addr().String())
	g := Guard{Target: target, Pin: resource.ListenerPin{UID: me}}
	u := NewUpstream(provider.Target{Addr: target}, g, NewTransport(g), netip.MustParseAddr("203.0.113.7"), testAppOrigin)
	t.Cleanup(func() { _ = u.Close() })
	return u, target
}

func get(t *testing.T, u *Upstream, path string, h http.Header) *http.Response {
	t.Helper()
	req, _ := http.NewRequest("GET", "http://ignored.example"+path, nil)
	if h != nil {
		req.Header = h
	}
	resp, err := u.RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp
}

// T19: a redirect to another port goes back to the browser, every time;
// the other port records zero accepts.
func TestT19RedirectsAreNotFollowed(t *testing.T) {
	otherL := listen(t, "tcp4", "127.0.0.1:0")
	loc := fmt.Sprintf("http://127.0.0.1:%d/", port(otherL))
	u, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, loc, http.StatusFound) })
	for i := 0; i < 3; i++ {
		resp := get(t, u, "/", nil)
		if resp.StatusCode != http.StatusFound || resp.Header.Get("Location") != loc {
			t.Fatalf("request %d: %d %q", i, resp.StatusCode, resp.Header.Get("Location"))
		}
	}
	if otherL.n.Load() != 0 {
		t.Fatalf("the redirect target was reached %d times", otherL.n.Load())
	}
}

// T20: a path naming another target is just a path.
func TestT20NoDynamicTargets(t *testing.T) {
	otherL := listen(t, "tcp4", "127.0.0.1:0")
	got := make(chan string, 1)
	u, target := newUpstream(t, func(w http.ResponseWriter, r *http.Request) { got <- r.URL.Path + "|" + r.Host })
	path := fmt.Sprintf("/127.0.0.1:%d/x", port(otherL))
	get(t, u, path, nil)
	if g := <-got; g != path+"|"+target.String() {
		t.Fatalf("upstream got %q", g)
	}
	if otherL.n.Load() != 0 {
		t.Fatal("the path's target was dialled")
	}
	req, _ := http.NewRequest("GET", "http://x/", nil)
	req.URL = &url.URL{Opaque: "//evil.example/x"}
	if _, err := u.RoundTrip(req); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Fatalf("opaque URL: %v", err)
	}
}

// T21: forged forwarding and Lem headers, hop-by-hop headers and those
// nominated in Connection are stripped; nothing is added but
// X-Forwarded-For from what the engine knows; Host is the literal target.
func TestT21Headers(t *testing.T) {
	got := make(chan http.Header, 1)
	hosts := make(chan string, 1)
	u, target := newUpstream(t, func(w http.ResponseWriter, r *http.Request) { got <- r.Header.Clone(); hosts <- r.Host })
	h := http.Header{}
	for k, v := range map[string]string{
		"X-Lem-Token": "t", "x-lem-other": "t", "Forwarded": "for=1.2.3.4", "X-Forwarded-For": "127.0.0.1",
		"X-Forwarded-Host": "evil", "X-Forwarded-Proto": "https", "X-Real-Ip": "127.0.0.1",
		"Connection": "keep-alive, X-Nominated", "X-Nominated": "secret", "Keep-Alive": "1", "Te": "trailers",
		"Proxy-Authorization": "Basic x", "Upgrade": "h2c", "Cookie": "a=b", "X-App": "kept", "Host": "evil.example",
	} {
		h[k] = []string{v}
	}
	get(t, u, "/", h)
	r := <-got
	for _, k := range []string{"X-Lem-Token", "X-Lem-Other", "Forwarded", "X-Forwarded-Host", "X-Forwarded-Proto",
		"X-Real-Ip", "X-Nominated", "Keep-Alive", "Te", "Proxy-Authorization", "Upgrade", "Authorization"} {
		if v := r.Get(k); v != "" {
			t.Errorf("upstream received %s: %q", k, v)
		}
	}
	if r.Get("X-Forwarded-For") != "203.0.113.7" {
		t.Errorf("X-Forwarded-For %q, want the engine's own value", r.Get("X-Forwarded-For"))
	}
	if r.Get("Cookie") != "a=b" || r.Get("X-App") != "kept" {
		t.Errorf("ordinary headers dropped: %v", r)
	}
	if host := <-hosts; host != target.String() {
		t.Errorf("Host %q, want %q", host, target)
	}
	// Without a client IP, a forged X-Forwarded-For is removed, not kept.
	if f := FilterRequestHeaders(http.Header{"X-Forwarded-For": {"127.0.0.1"}}, netip.Addr{}); f.Get("X-Forwarded-For") != "" {
		t.Fatal("forged X-Forwarded-For kept")
	}
}

func TestWebSocketHeadersAndClose(t *testing.T) {
	up := websocket.Upgrader{Subprotocols: []string{"vite-hmr"}} // default same-origin CheckOrigin
	got := make(chan *http.Request, 1)
	u, target := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		got <- r
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		for {
			mt, b, err := c.ReadMessage()
			if err != nil {
				return
			}
			_ = c.WriteMessage(mt, b)
		}
	})
	h := http.Header{"Cookie": {"s=1"}, "Origin": {testAppOrigin}, "Sec-Websocket-Protocol": {"other, vite-hmr"},
		"X-Lem-Token": {"t"}, "Authorization": {"Bearer x"}}
	c, _, err := u.DialWebSocket(context.Background(), "/hmr", "a=1", h)
	if err != nil {
		t.Fatal(err)
	}
	r := <-got
	if r.Host != target.String() || r.Header.Get("Cookie") != "s=1" || r.Header.Get("Origin") != "http://"+target.String() ||
		r.Header.Get("X-Lem-Token") != "" || r.Header.Get("Authorization") != "" || r.URL.RawQuery != "a=1" {
		t.Fatalf("upgrade request: host=%q %v", r.Host, r.Header)
	}
	if c.Subprotocol() != "vite-hmr" {
		t.Fatalf("subprotocol %q", c.Subprotocol())
	}
	_ = c.WriteMessage(websocket.TextMessage, []byte("ping"))
	if _, b, err := c.ReadMessage(); err != nil || string(b) != "ping" {
		t.Fatalf("echo: %q %v", b, err)
	}
	_ = u.Close()
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := c.ReadMessage(); err == nil {
		t.Fatal("WebSocket survived the stream's close")
	}
}
