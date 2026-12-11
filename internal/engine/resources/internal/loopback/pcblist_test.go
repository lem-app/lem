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
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// The fixtures are net.inet.tcp.pcblist_n buffers the ADR-0008 spike
// recorded (run S3, branch spike/macos, scripts/spike/fixtures/), with
// listeners on ports 47011-47016 of uid 502 (a second, non-admin user),
// 0 (root) and 501 (the runner user):
//
//	127.0.0.1:47011 uid 502   [::]:47012 uid 502 (dual-stack, vflag 0x3)
//	0.0.0.0:47013   uid 502   127.0.0.1:47014 uid 0
//	127.0.0.1:47015 uid 501   [::1]:47016 uid 502
//
// plus the image's own sockets: sshd on 0.0.0.0:22 and [::]:22 (uid 0), a
// listener on 127.0.0.1:8765 (uid 501), TIME_WAIT sockets on
// 127.0.0.1:49201 (uid 501), and established connections. The 26.7.2
// buffer also holds 13 items with xso_family 0 and uid 0, none LISTEN,
// which the kernel appends from user-space flows. The SHA-256 values are
// the ones ADR-0008 §6.6.1 records.
var pcblistFixtures = []struct {
	name, sha256 string
	items, tcp6  int
}{
	{"pcblist_n-macos-15.8.2.bin", "274d6b526bee670a338a222204ab71f7e0b215234ca0e611ff3efce27d99300c", 19, 3},
	{"pcblist_n-macos-26.7.2.bin", "c0d561a2f6453fa289ae02908b2957a0dd99067c2453a00cbe3c19bff2f3cb0a", 34, 3},
}

const (
	fixtureRunnerUID  = 501
	fixtureForeignUID = 502
	itemLen           = 616 // the six records of one PCB, padded
	firstItem         = 24  // after the header xinpgen
)

func fixture(t testing.TB, name, sum string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	if got := sha256.Sum256(b); hex.EncodeToString(got[:]) != sum {
		t.Fatalf("%s: SHA-256 %x, want %s (not the recorded buffer)", name, got, sum)
	}
	return b
}

// itemAt returns the offset of the PCB item whose local port is port.
func itemAt(t *testing.T, b []byte, port uint16) int {
	t.Helper()
	for off := firstItem; off+itemLen <= len(b)-xinpgenLen; off += itemLen {
		if binary.BigEndian.Uint16(b[off+offLport:]) == port {
			return off
		}
	}
	t.Fatalf("no item for port %d", port)
	return 0
}

// The recorded buffers parse into every listener with its owner, and
// FindListener's precedence rules apply to them as to /proc.
func TestPcblistFixtures(t *testing.T) {
	ap := netip.MustParseAddrPort
	found := func(uid uint32) Listener { return Listener{Found: true, UID: uid} }
	cases := []struct {
		dial netip.AddrPort
		want Listener
	}{
		{ap("127.0.0.1:47011"), found(fixtureForeignUID)},
		{ap("127.0.0.1:47012"), found(fixtureForeignUID)}, // [::] dual-stack serves 127.0.0.1
		{ap("[::1]:47012"), found(fixtureForeignUID)},     // and ::1, as the v6 wildcard
		{ap("127.0.0.1:47013"), found(fixtureForeignUID)}, // 0.0.0.0
		{ap("[::1]:47013"), Listener{}},                   // a v4 wildcard does not serve ::1
		{ap("127.0.0.1:47014"), found(0)},
		{ap("127.0.0.1:47015"), found(fixtureRunnerUID)},
		{ap("[::1]:47015"), Listener{}},
		{ap("[::1]:47016"), found(fixtureForeignUID)},
		{ap("127.0.0.1:47016"), Listener{}}, // a v6-only ::1 does not serve 127.0.0.1
		{ap("127.0.0.1:8765"), found(fixtureRunnerUID)},
		{ap("127.0.0.1:22"), found(0)},
		{ap("[::1]:22"), found(0)},
		{ap("127.0.0.1:49201"), Listener{}}, // TIME_WAIT is not a listener
		{ap("127.0.0.1:1"), Listener{}},
	}
	for _, f := range pcblistFixtures {
		tb, err := ParsePcblist(fixture(t, f.name, f.sha256))
		if err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		if n := len(tb.TCP) + len(tb.TCP6); n != f.items || len(tb.TCP6) != f.tcp6 {
			t.Fatalf("%s: %d rows (%d tcp6), want %d (%d)", f.name, n, len(tb.TCP6), f.items, f.tcp6)
		}
		for _, c := range cases {
			if got := FindListener(tb, c.dial); got != c.want {
				t.Errorf("%s: %v: got %+v, want %+v", f.name, c.dial, got, c.want)
			}
		}
		// The trap in the data: XNU's TCPS_TIME_WAIT is 10, /proc's LISTEN
		// is 0x0A. The row is there, and not LISTEN.
		tw := false
		for _, s := range tb.TCP {
			if s.Port == 49201 && s.Addr == netip.MustParseAddr("127.0.0.1") {
				tw = true
				if s.State == stListen {
					t.Errorf("%s: the TIME_WAIT socket on 127.0.0.1:49201 reads as LISTEN", f.name)
				}
			}
		}
		if !tw {
			t.Errorf("%s: no row for the TIME_WAIT socket on 127.0.0.1:49201", f.name)
		}
	}
}

// SECURE (ADR-0004 §4.2 on darwin, ADR-0008 §6.6): over the recorded
// tables, the guard's decision for the runner user (uid 501) refuses every
// listener of another user or root, and admits only the runner's own.
// Exact UIDs are asserted too, so an offset that reads another field (the
// natural-alignment mistake of run S1 put so_last_pid where so_uid is)
// fails here, in both directions.
func TestSECUREPcblistListenerOwner(t *testing.T) {
	for _, f := range pcblistFixtures {
		b := fixture(t, f.name, f.sha256)
		tb, err := ParsePcblist(b)
		if err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		g := Guard{Pin: resource.ListenerPin{UID: fixtureRunnerUID}}
		for _, a := range []string{"127.0.0.1:47011", "127.0.0.1:47012", "127.0.0.1:47013", "127.0.0.1:47014", "[::1]:47012", "[::1]:47016", "127.0.0.1:22"} {
			l := FindListener(tb, netip.MustParseAddrPort(a))
			if r := reason(g.checkListener(l, a)); r != ReasonForeign {
				t.Errorf("SECURE: %s: %s (listener %+v) for pin uid %d: %s, want %s", f.name, a, l, fixtureRunnerUID, r, ReasonForeign)
			}
		}
		for _, a := range []string{"127.0.0.1:47015", "127.0.0.1:8765"} {
			if err := g.checkListener(FindListener(tb, netip.MustParseAddrPort(a)), a); err != nil {
				t.Errorf("%s: the runner's own listener %s refused: %v", f.name, a, err)
			}
		}
		none := Guard{Pin: resource.ListenerPin{None: true}}
		if r := reason(none.checkListener(FindListener(tb, netip.MustParseAddrPort("127.0.0.1:47015")), "127.0.0.1:47015")); r != ReasonForeign {
			t.Errorf("SECURE: %s: none pin with a listener: %s", f.name, r)
		}

		// A TIME_WAIT socket of the pinned user must not win the exact-address
		// level over another user's wildcard listener on the same port: the
		// foreign 0.0.0.0:47013 (uid 502) is moved to the port of the
		// runner's TIME_WAIT 127.0.0.1:49201.
		m := bytes.Clone(b)
		binary.BigEndian.PutUint16(m[itemAt(t, m, 47013)+offLport:], 49201)
		mt, err := ParsePcblist(m)
		if err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		l := FindListener(mt, netip.MustParseAddrPort("127.0.0.1:49201"))
		if r := reason(g.checkListener(l, "127.0.0.1:49201")); r != ReasonForeign || l.UID != fixtureForeignUID {
			t.Errorf("SECURE: %s: a TIME_WAIT of uid %d hid the wildcard listener of uid %d: %+v, %s", f.name, fixtureRunnerUID, fixtureForeignUID, l, r)
		}

		// N1: uid 502's 0.0.0.0:47013 (a tcp row, level 2) and another uid's
		// dual-stack [::] on the same port (level 3): the item of [::]:47012
		// is moved to 47013 and given uid 501. XNU may hand 127.0.0.1:47013
		// to either, so the dial is refused for pin 502 as well as for 501.
		m = bytes.Clone(b)
		ds := itemAt(t, m, 47012)
		binary.BigEndian.PutUint16(m[ds+offLport:], 47013)
		le.PutUint32(m[ds+104+offSoUID:], fixtureRunnerUID)
		if mt, err = ParsePcblist(m); err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		l = FindListener(mt, netip.MustParseAddrPort("127.0.0.1:47013"))
		for _, pin := range []uint32{fixtureForeignUID, fixtureRunnerUID} {
			pg := Guard{Pin: resource.ListenerPin{UID: pin}}
			if r := reason(pg.checkListener(l, "127.0.0.1:47013")); r != ReasonForeign {
				t.Errorf("SECURE: %s: 0.0.0.0:47013 (uid %d) beside [::]:47013 (uid %d), pin uid %d: %+v, %s", f.name, fixtureForeignUID, fixtureRunnerUID, pin, l, r)
			}
		}

		// S2-pre (review of PR #308): the same dual-stack item read as 0x2,
		// as XNU shows it while its owner's bind([::1]:0) waits for the
		// table lock. It is still a socket without IPV6_V6ONLY, which takes
		// IPv4 again once the bind fails, so the dial is still refused.
		m[ds+offVflag] = vflagIPv6
		if mt, err = ParsePcblist(m); err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		l = FindListener(mt, netip.MustParseAddrPort("127.0.0.1:47013"))
		pg := Guard{Pin: resource.ListenerPin{UID: fixtureForeignUID}}
		if r := reason(pg.checkListener(l, "127.0.0.1:47013")); r != ReasonForeign {
			t.Errorf("SECURE: %s: 0.0.0.0:47013 (uid %d) beside a dual-stack [::]:47013 (uid %d) read as vflag 0x2, pin uid %d: %+v, %s", f.name, fixtureForeignUID, fixtureRunnerUID, fixtureForeignUID, l, r)
		}

		// V1: the item made truly v6-only (IN6P_IPV6_V6ONLY set, vflag 0x2),
		// which anyone may bind beside an IPv4 listener and which XNU never
		// hands an IPv4 connection: the owner of 0.0.0.0:47013 (uid 502)
		// stays allowed.
		le.PutUint32(m[ds+offInpFlags:], le.Uint32(m[ds+offInpFlags:])|in6pV6Only)
		if mt, err = ParsePcblist(m); err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		l = FindListener(mt, netip.MustParseAddrPort("127.0.0.1:47013"))
		if err := pg.checkListener(l, "127.0.0.1:47013"); err != nil || l.Ambiguous {
			t.Errorf("%s: 0.0.0.0:47013 (uid %d) beside a v6-only [::]:47013 (uid %d), pin uid %d: %+v, %v", f.name, fixtureForeignUID, fixtureRunnerUID, fixtureForeignUID, l, err)
		}
	}
}

// The recorded sockets' xso_family and IN6P_IPV6_V6ONLY decide which rows
// are VflagFixed: the AF_INET listeners and the two v6-only ones
// ([::1]:47016, sshd's [::]:22), not the dual-stack [::]:47012, nor an
// AF_INET6 socket connected to an IPv4 peer (vflag 0x1, family 30), nor a
// user-space item (family 0).
func TestPcblistVflagFixed(t *testing.T) {
	for _, f := range pcblistFixtures {
		tb, err := ParsePcblist(fixture(t, f.name, f.sha256))
		if err != nil {
			t.Fatal(err)
		}
		fixed := map[string]bool{}
		untrusted := 0
		for _, s := range append(append([]Socket{}, tb.TCP...), tb.TCP6...) {
			if s.State == stListen {
				fixed[netip.AddrPortFrom(s.Addr, s.Port).String()] = s.VflagFixed
			} else if !s.VflagFixed {
				untrusted++
			}
		}
		want := map[string]bool{
			"127.0.0.1:47011": true, "[::]:47012": false, "0.0.0.0:47013": true, "127.0.0.1:47014": true,
			"127.0.0.1:47015": true, "[::1]:47016": true, "127.0.0.1:8765": true, "0.0.0.0:22": true, "[::]:22": true,
		}
		if fmt.Sprint(fixed) != fmt.Sprint(want) {
			t.Errorf("%s: listeners' VflagFixed %v, want %v", f.name, fixed, want)
		}
		// 15.8.2: 6 AF_INET6 sockets connected to IPv4 peers; 26.7.2: 7 of
		// them and 13 user-space items.
		if want := map[string]int{"pcblist_n-macos-15.8.2.bin": 6, "pcblist_n-macos-26.7.2.bin": 20}[f.name]; untrusted != want {
			t.Errorf("%s: %d non-listeners not VflagFixed, want %d", f.name, untrusted, want)
		}
	}
}

// SECURE (review of PR #308, S2-pre), over the recorded table: the
// pinned user (uid 501) listens on a dual-stack [::]:47012 with
// SO_REUSEPORT, joined by uid 502's dual-stack [::]:47012 (the fixture's
// item), which its owner holds flipped for the read with a failing bind:
// vflag 0x2 (bind([::1]:0)) or 0x1 (bind([::ffff:127.0.0.1]:0)). Every
// dial is refused, and app.discover lists the port as foreign and sends
// it no title request. Also flipped: uid 502's 127.0.0.1:47011 made the
// AF_INET6 socket bound to ::ffff:127.0.0.1 that it could be, read as 0x2,
// beside the pinned user's 0.0.0.0:47011.
func TestSECUREPcblistForeignVflagFlip(t *testing.T) {
	g := Guard{Pin: resource.ListenerPin{UID: fixtureRunnerUID}}
	none := Guard{Pin: resource.ListenerPin{None: true}}
	for _, f := range pcblistFixtures {
		good := fixture(t, f.name, f.sha256)
		// The pinned user's [::]:47012: a copy of uid 502's item, inserted
		// first (the buffer is items between the header and the trailer).
		ds := itemAt(t, good, 47012)
		own := bytes.Clone(good[ds : ds+itemLen])
		le.PutUint32(own[104+offSoUID:], fixtureRunnerUID)
		base := append(append(bytes.Clone(good[:firstItem]), own...), good[firstItem:]...)
		foreign := ds + itemLen // every original item moved by one
		if le.Uint32(base[foreign+104+offSoUID:]) != fixtureForeignUID || binary.BigEndian.Uint16(base[foreign+offLport:]) != 47012 {
			t.Fatalf("%s: uid 502's [::]:47012 not found", f.name)
		}
		for _, x := range []struct {
			name  string
			vflag byte
		}{{"0x3 (not flipped)", vflagIPv4 | vflagIPv6}, {"0x2 (bind([::1]:0))", vflagIPv6}, {"0x1 (bind([::ffff:127.0.0.1]:0))", vflagIPv4}} {
			m := bytes.Clone(base)
			m[foreign+offVflag] = x.vflag
			tb, err := ParsePcblist(m)
			if err != nil {
				t.Fatalf("%s: %v", f.name, err)
			}
			for _, a := range []string{"127.0.0.1:47012", "[::1]:47012"} {
				l := FindListener(tb, netip.MustParseAddrPort(a))
				if r := reason(g.checkListener(l, a)); r != ReasonForeign {
					t.Errorf("SECURE: %s: uid 502's [::]:47012 read as vflag %s beside uid 501's [::]: dial %s for pin uid 501: %+v, %s", f.name, x.name, a, l, r)
				}
			}
			listed, rows, _ := discover(tb, DiscoverRequest{EngineUID: fixtureRunnerUID}, "")
			if d, ok := byPort(listed)[47012]; !ok || !d.Foreign || d.UID != nil {
				t.Errorf("SECURE: %s: vflag %s: app.discover lists 47012 as %+v (ok %v), want foreign with no single owner", f.name, x.name, d, ok)
			}
			tf := newTitleFetch(fixtureRunnerUID, "/proc")
			var dialled func() []uint16
			tf.dial, dialled = recordDials()
			tf.titles(context.Background(), listed, rows)
			if slices.Contains(dialled(), 47012) {
				t.Errorf("SECURE: %s: vflag %s: app.discover sent 47012 a title request (dialled %v)", f.name, x.name, dialled())
			}
			if !slices.Contains(dialled(), 47015) {
				t.Errorf("%s: vflag %s: the control, uid 501's own 127.0.0.1:47015, was not asked for a title (dialled %v)", f.name, x.name, dialled())
			}
		}

		// The foreign [::] alone, read as 0x2 (for 127.0.0.1) or as 0x1
		// (for ::1): a none pin, which allows a dial only where nothing
		// listens, is refused.
		for _, x := range []struct {
			vflag byte
			dial  string
		}{{vflagIPv6, "127.0.0.1:47012"}, {vflagIPv4, "[::1]:47012"}} {
			m := bytes.Clone(good)
			m[ds+offVflag] = x.vflag
			tb, err := ParsePcblist(m)
			if err != nil {
				t.Fatal(err)
			}
			l := FindListener(tb, netip.MustParseAddrPort(x.dial))
			if r := reason(none.checkListener(l, x.dial)); r != ReasonForeign {
				t.Errorf("SECURE: %s: none pin, uid 502's [::]:47012 alone read as vflag %#x, dial %s: %+v, %s", f.name, x.vflag, x.dial, l, r)
			}
		}

		// uid 502's 127.0.0.1:47011 as an AF_INET6 socket bound to
		// ::ffff:127.0.0.1, read as 0x2 (a tcp6 ::127.0.0.1 row), beside
		// uid 501's 0.0.0.0:47011 (the item of 0.0.0.0:47013 moved and
		// given uid 501). XNU hands 127.0.0.1 to the exact address first.
		m := bytes.Clone(good)
		ex, wc := itemAt(t, m, 47011), itemAt(t, m, 47013)
		le.PutUint32(m[ex+104+offFamily:], afInet6)
		m[ex+offVflag] = vflagIPv6
		binary.BigEndian.PutUint16(m[wc+offLport:], 47011)
		le.PutUint32(m[wc+104+offSoUID:], fixtureRunnerUID)
		tb, err := ParsePcblist(m)
		if err != nil {
			t.Fatal(err)
		}
		l := FindListener(tb, netip.MustParseAddrPort("127.0.0.1:47011"))
		if r := reason(g.checkListener(l, "127.0.0.1:47011")); r != ReasonForeign {
			t.Errorf("SECURE: %s: uid 502's ::ffff:127.0.0.1:47011 read as vflag 0x2 beside uid 501's 0.0.0.0: %+v, %s", f.name, l, r)
		}
	}
}

// SECURE (ADR-0004 §4.2 on darwin): an item with inp_vflag 0 is a dead
// PCB, one in_pcbdetach cleared and left for the garbage collector (a
// macOS CI runner had one, and the whole table failed). XNU's lookups skip
// it, so no connection reaches it. Between two good items it gives no
// row, the rest of the table is read as before, and it is never taken for
// a listener: not the pinned user's own, not listed by app.discover, never
// sent a title request.
func TestSECUREPcblistDeadPCB(t *testing.T) {
	for _, f := range pcblistFixtures {
		good := fixture(t, f.name, f.sha256)
		want, err := ParsePcblist(good)
		if err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		// The runner's own LISTEN socket on 127.0.0.1:47015, made dead.
		b := bytes.Clone(good)
		it := itemAt(t, b, 47015)
		if it == firstItem || it+itemLen == len(b)-xinpgenLen {
			t.Fatalf("%s: the item of 47015 is not between two others", f.name)
		}
		b[it+offVflag] = 0
		tb, err := ParsePcblist(b)
		if err != nil {
			t.Fatalf("%s: a dead PCB failed the table: %v", f.name, err)
		}
		drop := func(rows []Socket) []Socket {
			return slices.DeleteFunc(slices.Clone(rows), func(s Socket) bool { return s.Port == 47015 })
		}
		if fmt.Sprint(tb.TCP) != fmt.Sprint(drop(want.TCP)) || fmt.Sprint(tb.TCP6) != fmt.Sprint(drop(want.TCP6)) || !tb.Darwin {
			t.Errorf("%s: the other rows changed around the dead PCB:\n got %v %v\nwant %v %v", f.name, tb.TCP, tb.TCP6, drop(want.TCP), drop(want.TCP6))
		}
		if n := len(tb.TCP) + len(tb.TCP6); n != f.items-1 {
			t.Errorf("%s: %d rows, want %d", f.name, n, f.items-1)
		}

		g := Guard{Pin: resource.ListenerPin{UID: fixtureRunnerUID}}
		l := FindListener(tb, netip.MustParseAddrPort("127.0.0.1:47015"))
		if r := reason(g.checkListener(l, "127.0.0.1:47015")); l != (Listener{}) || r != ReasonNoListen {
			t.Errorf("SECURE: %s: the dead PCB on 127.0.0.1:47015 (uid %d) reads as %+v, guard %s, want no listener and %s", f.name, fixtureRunnerUID, l, r, ReasonNoListen)
		}

		// Moved to the port of uid 502's 0.0.0.0:47013, the dead PCB of the
		// runner on the exact address must not win the first precedence
		// level: the dial stays another user's.
		binary.BigEndian.PutUint16(b[it+offLport:], 47013)
		if tb, err = ParsePcblist(b); err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		l = FindListener(tb, netip.MustParseAddrPort("127.0.0.1:47013"))
		if r := reason(g.checkListener(l, "127.0.0.1:47013")); r != ReasonForeign || l.UID != fixtureForeignUID {
			t.Errorf("SECURE: %s: a dead PCB of uid %d hid the listener of uid %d on 47013: %+v, %s", f.name, fixtureRunnerUID, fixtureForeignUID, l, r)
		}

		// app.discover lists no row for it, so no title fetch dials it.
		binary.BigEndian.PutUint16(b[it+offLport:], 47015)
		if tb, err = ParsePcblist(b); err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		ds, rows, _ := discover(tb, DiscoverRequest{EngineUID: fixtureRunnerUID}, "")
		if d, ok := byPort(ds)[47015]; ok {
			t.Errorf("SECURE: %s: the dead PCB is listed: %+v", f.name, d)
		}
		for i := range ds {
			ds[i].Process = "" // the recorded PIDs name nothing on this host
		}
		tf := newTitleFetch(fixtureRunnerUID, "/proc")
		var dialled func() []uint16
		tf.dial, dialled = recordDials()
		tf.titles(context.Background(), ds, rows)
		if got := dialled(); slices.Contains(got, 47015) || !slices.Contains(got, 8765) {
			t.Errorf("SECURE: %s: dialled %v, want the runner's 8765 and never the dead 47015", f.name, got)
		}
	}
}

// Anything but the measured shape fails the whole table: nothing partial
// is returned, so the guard refuses ("listener check failed").
func TestPcblistFailsClosed(t *testing.T) {
	f := pcblistFixtures[0]
	good := fixture(t, f.name, f.sha256)
	if (len(good)-firstItem-xinpgenLen)%itemLen != 0 {
		t.Fatalf("fixture length %d is not header + n items + trailer", len(good))
	}
	mustFail := func(name string, b []byte) {
		t.Helper()
		tb, err := ParsePcblist(b)
		if err == nil || len(tb.TCP)+len(tb.TCP6) != 0 {
			t.Errorf("%s: accepted (%d rows, err %v)", name, len(tb.TCP)+len(tb.TCP6), err)
		}
	}
	mutate := func(name string, fn func(b []byte) []byte) {
		t.Helper()
		mustFail(name, fn(bytes.Clone(good)))
	}
	put32 := func(b []byte, off int, v uint32) []byte { le.PutUint32(b[off:], v); return b }

	// Every truncation, at a record boundary or inside one, and nothing at all.
	for n := 0; n < len(good); n++ {
		tb, err := ParsePcblist(good[:n])
		if err == nil || len(tb.TCP)+len(tb.TCP6) != 0 {
			t.Fatalf("truncated to %d of %d bytes: accepted (%d rows)", n, len(good), len(tb.TCP)+len(tb.TCP6))
		}
	}
	mustFail("nil", nil)
	mutate("bytes after the trailer", func(b []byte) []byte { return append(b, make([]byte, 8)...) })
	mutate("a second trailer", func(b []byte) []byte { return append(b, b[len(b)-xinpgenLen:]...) })
	mutate("no trailer, an item instead", func(b []byte) []byte {
		return append(b[:len(b)-xinpgenLen:len(b)-xinpgenLen], b[firstItem:firstItem+itemLen]...)
	})
	for _, l := range []uint32{0, 8, 23, 25, 32, 112} {
		mutate(fmt.Sprintf("header xig_len %d", l), func(b []byte) []byte { return put32(b, 0, l) })
	}

	// Record offsets within an item: inpcb 0, socket 104, rcvbuf 208,
	// sndbuf 240, stats 272, tcpcb 408.
	recOff := []int{0, 104, 208, 240, 272, 408}
	item := firstItem + 3*itemLen
	for i, r := range pcbRecords {
		at := item + recOff[i]
		// Natural alignment would give 112 for xinpcb_n and xsocket_n; any
		// other length for the kind is a changed layout.
		for _, l := range []uint32{r.len - 8, r.len - 4, r.len + 4, r.len + 8, 112, 0} {
			if l == r.len {
				continue
			}
			mutate(fmt.Sprintf("kind %#x with length %d", r.kind, l), func(b []byte) []byte { return put32(b, at, l) })
		}
		mutate(fmt.Sprintf("record %d of kind 0x40 (unknown)", i), func(b []byte) []byte { return put32(b, at+4, 0x40) })
		mutate(fmt.Sprintf("record %d of kind 0", i), func(b []byte) []byte { return put32(b, at+4, 0) })
		next := pcbRecords[(i+1)%len(pcbRecords)]
		mutate(fmt.Sprintf("record %d of kind %#x (out of order)", i, next.kind), func(b []byte) []byte {
			put32(b, at, next.len)
			return put32(b, at+4, next.kind)
		})
		mutate(fmt.Sprintf("record %d of kind %#x missing", i, r.kind), func(b []byte) []byte {
			end := at + roundup8(int(r.len))
			return append(b[:at:at], b[end:]...)
		})
	}
	mutate("a duplicated xsocket_n", func(b []byte) []byte {
		so := item + recOff[1]
		dup := bytes.Clone(b[so : so+104])
		return append(b[:so+104:so+104], append(dup, b[so+104:]...)...)
	})
	// 0 is a dead PCB, skipped (TestSECUREPcblistDeadPCB); any other value
	// outside 0x1-0x3 is not a layout the parser knows.
	for _, v := range []byte{0x4, 0x5, 0x6, 0x7, 0x80} {
		mutate(fmt.Sprintf("inp_vflag %#x", v), func(b []byte) []byte { b[item+offVflag] = v; return b })
	}
	// A dead PCB's records are checked as any item's.
	mutate("inp_vflag 0 with xso_protocol 17", func(b []byte) []byte {
		b[item+offVflag] = 0
		return put32(b, item+recOff[1]+offProtocol, 17)
	})
	mutate("inp_vflag 0 with a record of the wrong length", func(b []byte) []byte {
		b[item+offVflag] = 0
		return put32(b, item+recOff[2], 40)
	})
	mutate("xso_protocol 17 (UDP)", func(b []byte) []byte { return put32(b, item+recOff[1]+offProtocol, 17) })
	for _, st := range []int32{-1, 11, 0x7fffffff} {
		mutate(fmt.Sprintf("t_state %d", st), func(b []byte) []byte { return put32(b, item+recOff[5]+offTState, uint32(st)) })
	}

	// Non-rules: xig_count (header and trailer) is not the item count, and
	// is not read.
	want, err := ParsePcblist(good)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []uint32{0, 1, 1000, 0xffffffff} {
		b := bytes.Clone(good)
		put32(b, 4, c)
		put32(b, len(b)-xinpgenLen+4, c)
		got, err := ParsePcblist(b)
		if err != nil || fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("xig_count %d changed the result: %v", c, err)
		}
	}
}

func FuzzParsePcblist(f *testing.F) {
	for _, x := range pcblistFixtures {
		f.Add(fixture(f, x.name, x.sha256))
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		tb, err := ParsePcblist(b)
		if err != nil {
			if len(tb.TCP)+len(tb.TCP6) != 0 {
				t.Fatal("rows returned with an error")
			}
			return
		}
		// Every item gives a row except a dead PCB (inp_vflag 0).
		items := (len(b) - firstItem - xinpgenLen) / itemLen
		if n := len(tb.TCP) + len(tb.TCP6); (len(b)-firstItem-xinpgenLen)%itemLen != 0 || n > items {
			t.Fatalf("%d rows from %d bytes", n, len(b))
		}
		for _, s := range tb.TCP {
			if !s.Addr.Is4() || (s.State != stListen && s.State != stNotListen) {
				t.Fatalf("tcp row %+v", s)
			}
		}
		for _, s := range tb.TCP6 {
			if !s.Addr.Is6() || (s.State != stListen && s.State != stNotListen) {
				t.Fatalf("tcp6 row %+v", s)
			}
		}
		FindListener(tb, netip.MustParseAddrPort("127.0.0.1:47011"))
	})
}
