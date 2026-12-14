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

// Recorded macOS buffers; uid 501 is the runner, 502 another user:
//
//	127.0.0.1:47011 uid 502   [::]:47012 uid 502 (dual-stack, vflag 0x3)
//	0.0.0.0:47013   uid 502   127.0.0.1:47014 uid 0
//	127.0.0.1:47015 uid 501   [::1]:47016 uid 502
//
// plus sshd on :22 (uid 0), TIME_WAIT on 127.0.0.1:49201 (uid 501), and in
// 26.7.2 13 user-space items (xso_family 0), none LISTEN.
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

// The parser never reads inp_flags: an AF_INET6 row is never trusted. Tests plant
// IN6P_IPV6_V6ONLY to show it buys no trust.
const (
	offInpFlags = 36
	in6pV6Only  = 0x8000
)

type rawItem struct {
	port         uint16
	uid          uint32
	family       int32
	vflag        byte
	inpFlags     uint32
	handle, gen  uint64
	listen, dead bool
}

func rawItems(b []byte) []rawItem {
	var out []rawItem
	for off := firstItem; off+itemLen <= len(b)-xinpgenLen; off += itemLen {
		so, tcp := off+104, off+408
		out = append(out, rawItem{
			port: binary.BigEndian.Uint16(b[off+offLport:]), uid: le.Uint32(b[so+offSoUID:]),
			family: int32(le.Uint32(b[so+offFamily:])), vflag: b[off+offVflag], inpFlags: le.Uint32(b[off+offInpFlags:]),
			handle: le.Uint64(b[so+offXsoSo:]), gen: le.Uint64(b[off+offGen:]),
			listen: le.Uint32(b[tcp+offTState:]) == tcpsListen, dead: b[off+offVflag] == 0,
		})
	}
	return out
}

// singleReading is the old one-reading rule, every inp_vflag believed; test-only,
// to show it allows a table the rule refuses.
func singleReading(tb Tables, a netip.AddrPort) Listener {
	l, _ := findLevels(tb, a)
	return l
}

// v6OnlyTrusted is a rejected rule trusting IN6P_IPV6_V6ONLY with vflag 0x2: a
// foreign socket can carry the bit and still take IPv4.
func v6OnlyTrusted(b []byte, tb Tables, a netip.AddrPort) Listener {
	type key struct {
		handle, gen uint64
		uid         uint32
		port        uint16
	}
	trusted := map[key]bool{}
	for _, r := range rawItems(b) {
		if r.family == afInet6 && r.vflag == vflagIPv6 && r.inpFlags&in6pV6Only != 0 {
			trusted[key{r.handle, r.gen, r.uid, r.port}] = true
		}
	}
	w := Tables{TCP: slices.Clone(tb.TCP), Darwin: true}
	for _, s := range tb.TCP6 {
		if !trusted[key{s.Handle, s.Gen, s.UID, s.Port}] {
			a16 := s.Addr.As16()
			v4 := s
			v4.Addr, v4.V6Only = netip.AddrFrom4([4]byte(a16[12:])), false
			w.TCP = append(w.TCP, v4)
			s.V6Only = false
		}
		w.TCP6 = append(w.TCP6, s)
	}
	for _, s := range tb.TCP {
		if !s.VflagFixed {
			var a16 [16]byte
			v4 := s.Addr.As4()
			copy(a16[12:], v4[:])
			s.Addr = netip.AddrFrom16(a16)
			w.TCP6 = append(w.TCP6, s)
		}
	}
	l, rows := findLevels(tb, a)
	wl, wrows := findLevels(w, a)
	l, _ = agree(l, rows, wl, wrows)
	return l
}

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

// Exact UIDs are asserted so an offset that reads another field (so_last_pid
// where so_uid is, under natural alignment) fails here.
func TestPcblistListenerOwner(t *testing.T) {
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
				t.Errorf("%s: %s (listener %+v) for pin uid %d: %s, want %s", f.name, a, l, fixtureRunnerUID, r, ReasonForeign)
			}
		}
		for _, a := range []string{"127.0.0.1:47015", "127.0.0.1:8765"} {
			if err := g.checkListener(FindListener(tb, netip.MustParseAddrPort(a)), a); err != nil {
				t.Errorf("%s: the runner's own listener %s refused: %v", f.name, a, err)
			}
		}
		none := Guard{Pin: resource.ListenerPin{None: true}}
		if r := reason(none.checkListener(FindListener(tb, netip.MustParseAddrPort("127.0.0.1:47015")), "127.0.0.1:47015")); r != ReasonForeign {
			t.Errorf("%s: none pin with a listener: %s", f.name, r)
		}

		// A TIME_WAIT socket of the pinned user must not win the exact-address level
		// over another user's wildcard listener on the same port.
		m := bytes.Clone(b)
		binary.BigEndian.PutUint16(m[itemAt(t, m, 47013)+offLport:], 49201)
		mt, err := ParsePcblist(m)
		if err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		l := FindListener(mt, netip.MustParseAddrPort("127.0.0.1:49201"))
		if r := reason(g.checkListener(l, "127.0.0.1:49201")); r != ReasonForeign || l.UID != fixtureForeignUID {
			t.Errorf("%s: a TIME_WAIT of uid %d hid the wildcard listener of uid %d: %+v, %s", f.name, fixtureRunnerUID, fixtureForeignUID, l, r)
		}

		// XNU may hand 127.0.0.1:47013 to uid 502's tcp 0.0.0.0 row or to the dual-stack
		// [::] moved there, so the dial is refused for pin 502 as well as 501.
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
				t.Errorf("%s: 0.0.0.0:47013 (uid %d) beside [::]:47013 (uid %d), pin uid %d: %+v, %s", f.name, fixtureForeignUID, fixtureRunnerUID, pin, l, r)
			}
		}

		// Read as 0x2 while its owner's bind([::1]:0) waits for the table lock; without
		// IPV6_V6ONLY it takes IPv4 again once the bind fails.
		m[ds+offVflag] = vflagIPv6
		if mt, err = ParsePcblist(m); err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		l = FindListener(mt, netip.MustParseAddrPort("127.0.0.1:47013"))
		pg := Guard{Pin: resource.ListenerPin{UID: fixtureForeignUID}}
		if r := reason(pg.checkListener(l, "127.0.0.1:47013")); r != ReasonForeign {
			t.Errorf("%s: 0.0.0.0:47013 (uid %d) beside a dual-stack [::]:47013 (uid %d) read as vflag 0x2, pin uid %d: %+v, %s", f.name, fixtureForeignUID, fixtureRunnerUID, fixtureForeignUID, l, r)
		}

		// With IN6P_IPV6_V6ONLY and 0x2 it may be truly v6-only or left at 0x3 by a failed
		// bind; the table cannot tell, so the refusal is the accepted cost.
		le.PutUint32(m[ds+offInpFlags:], le.Uint32(m[ds+offInpFlags:])|in6pV6Only)
		if mt, err = ParsePcblist(m); err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		l = FindListener(mt, netip.MustParseAddrPort("127.0.0.1:47013"))
		if r := reason(pg.checkListener(l, "127.0.0.1:47013")); r != ReasonForeign {
			t.Errorf("%s: 0.0.0.0:47013 (uid %d) beside an IPV6_V6ONLY [::]:47013 (uid %d) read as 0x2, pin uid %d: %+v, %s", f.name, fixtureForeignUID, fixtureRunnerUID, fixtureForeignUID, l, r)
		}
	}
}

// Only an AF_INET socket read as 0x1 is VflagFixed: no AF_INET6 one (even with
// IPV6_V6ONLY or an IPv4 peer), no tcp6 row, no user-space item.
func TestPcblistVflagFixed(t *testing.T) {
	for _, f := range pcblistFixtures {
		b := fixture(t, f.name, f.sha256)
		tb, err := ParsePcblist(b)
		if err != nil {
			t.Fatal(err)
		}
		fixed := map[string]bool{}
		for _, s := range append(append([]Socket{}, tb.TCP...), tb.TCP6...) {
			if s.State == stListen {
				fixed[netip.AddrPortFrom(s.Addr, s.Port).String()] = s.VflagFixed
			}
		}
		want := map[string]bool{
			"127.0.0.1:47011": true, "[::]:47012": false, "0.0.0.0:47013": true, "127.0.0.1:47014": true,
			"127.0.0.1:47015": true, "[::1]:47016": false, "127.0.0.1:8765": true, "0.0.0.0:22": true, "[::]:22": false,
		}
		if fmt.Sprint(fixed) != fmt.Sprint(want) {
			t.Errorf("%s: listeners' VflagFixed %v, want %v", f.name, fixed, want)
		}
		for _, s := range tb.TCP6 {
			if s.VflagFixed {
				t.Errorf("%s: tcp6 row %+v is VflagFixed", f.name, s)
			}
		}
		// The two V6ONLY listeners really carry the bit the rule no longer trusts.
		raw, v6only := rawItems(b), 0
		fams := map[int32]int{}
		for _, r := range raw {
			fams[r.family]++
			if r.listen && r.family == afInet6 && r.inpFlags&in6pV6Only != 0 {
				v6only++
			}
		}
		for _, s := range append(append([]Socket{}, tb.TCP...), tb.TCP6...) {
			i := slices.IndexFunc(raw, func(r rawItem) bool { return r.handle == s.Handle && r.gen == s.Gen })
			if i < 0 {
				t.Fatalf("%s: no item for row %+v", f.name, s)
			}
			if w := raw[i].family == afInet && raw[i].vflag == vflagIPv4; s.VflagFixed != w {
				t.Errorf("%s: row %+v (family %d, vflag %#x): VflagFixed %v, want %v", f.name, s, raw[i].family, raw[i].vflag, s.VflagFixed, w)
			}
		}
		if v6only != 2 {
			t.Errorf("%s: %d AF_INET6 listeners with IN6P_IPV6_V6ONLY, want 2 ([::1]:47016, [::]:22)", f.name, v6only)
		}
		t.Logf("%s: items per xso_family %v", f.name, fams)
	}
}

// uid 502's dual-stack [::]:47012 beside the pinned user's SO_REUSEPORT one, read
// as 0x2 or 0x1 during a failing bind: every dial is refused and discover lists it
// foreign. Also the poisoned (V6ONLY, really 0x3) and ::ffff:127.0.0.1 shapes.
func TestPcblistForeignVflagFlip(t *testing.T) {
	g := Guard{Pin: resource.ListenerPin{UID: fixtureRunnerUID}}
	none := Guard{Pin: resource.ListenerPin{None: true}}
	for _, f := range pcblistFixtures {
		good := fixture(t, f.name, f.sha256)
		// Inserted first: the buffer is items between the header and the trailer.
		ds := itemAt(t, good, 47012)
		own := bytes.Clone(good[ds : ds+itemLen])
		le.PutUint32(own[104+offSoUID:], fixtureRunnerUID)
		base := append(append(bytes.Clone(good[:firstItem]), own...), good[firstItem:]...)
		foreign := ds + itemLen // every original item moved by one
		if le.Uint32(base[foreign+104+offSoUID:]) != fixtureForeignUID || binary.BigEndian.Uint16(base[foreign+offLport:]) != 47012 {
			t.Fatalf("%s: uid 502's [::]:47012 not found", f.name)
		}
		for _, x := range []struct {
			name   string
			vflag  byte
			v6only bool // IN6P_IPV6_V6ONLY set in inp_flags
		}{
			{"0x3 (not flipped)", vflagIPv4 | vflagIPv6, false},
			{"0x2 (bind([::1]:0))", vflagIPv6, false},
			{"0x1 (bind([::ffff:127.0.0.1]:0))", vflagIPv4, false},
			{"0x2 with IPV6_V6ONLY (poisoned, really 0x3)", vflagIPv6, true},
		} {
			m := bytes.Clone(base)
			m[foreign+offVflag] = x.vflag
			if x.v6only {
				le.PutUint32(m[foreign+offInpFlags:], le.Uint32(m[foreign+offInpFlags:])|in6pV6Only)
			}
			tb, err := ParsePcblist(m)
			if err != nil {
				t.Fatalf("%s: %v", f.name, err)
			}
			if x.v6only {
				// The shape bites: both earlier rules allow this table.
				a := netip.MustParseAddrPort("127.0.0.1:47012")
				if l := singleReading(tb, a); g.checkListener(l, a.String()) != nil {
					t.Fatalf("%s: %s: the single reading refuses already (%+v): the plant shows nothing", f.name, x.name, l)
				}
				if l := v6OnlyTrusted(m, tb, a); g.checkListener(l, a.String()) != nil {
					t.Fatalf("%s: %s: trusting IPV6_V6ONLY refuses already (%+v): the plant shows nothing", f.name, x.name, l)
				}
			}
			for _, a := range []string{"127.0.0.1:47012", "[::1]:47012"} {
				l := FindListener(tb, netip.MustParseAddrPort(a))
				if r := reason(g.checkListener(l, a)); r != ReasonForeign {
					t.Errorf("%s: uid 502's [::]:47012 read as vflag %s beside uid 501's [::]: dial %s for pin uid 501: %+v, %s", f.name, x.name, a, l, r)
				}
			}
			listed, rows, _ := discover(tb, DiscoverRequest{EngineUID: fixtureRunnerUID}, "")
			if d, ok := byPort(listed)[47012]; !ok || !d.Foreign || d.UID != nil {
				t.Errorf("%s: vflag %s: app.discover lists 47012 as %+v (ok %v), want foreign with no single owner", f.name, x.name, d, ok)
			}
			tf := newTitleFetch(fixtureRunnerUID, "/proc")
			var dialled func() []uint16
			tf.dial, dialled = recordDials()
			tf.titles(context.Background(), listed, rows)
			if slices.Contains(dialled(), 47012) {
				t.Errorf("%s: vflag %s: app.discover sent 47012 a title request (dialled %v)", f.name, x.name, dialled())
			}
			if !slices.Contains(dialled(), 47015) {
				t.Errorf("%s: vflag %s: the control, uid 501's own 127.0.0.1:47015, was not asked for a title (dialled %v)", f.name, x.name, dialled())
			}
		}

		// A none pin allows a dial only where nothing listens.
		for _, x := range []struct {
			vflag  byte
			v6only bool
			dial   string
		}{{vflagIPv6, false, "127.0.0.1:47012"}, {vflagIPv4, false, "[::1]:47012"}, {vflagIPv6, true, "127.0.0.1:47012"}} {
			m := bytes.Clone(good)
			m[ds+offVflag] = x.vflag
			if x.v6only {
				le.PutUint32(m[ds+offInpFlags:], le.Uint32(m[ds+offInpFlags:])|in6pV6Only)
			}
			tb, err := ParsePcblist(m)
			if err != nil {
				t.Fatal(err)
			}
			l := FindListener(tb, netip.MustParseAddrPort(x.dial))
			if r := reason(none.checkListener(l, x.dial)); r != ReasonForeign {
				t.Errorf("%s: none pin, uid 502's [::]:47012 alone read as vflag %#x (IPV6_V6ONLY %v), dial %s: %+v, %s", f.name, x.vflag, x.v6only, x.dial, l, r)
			}
		}

		// If the owner's setsockopt won before the bind's IPv4 conflict check, XNU let
		// both coexist without SO_REUSEPORT, both mapped wildcards for 127.0.0.1.
		m := bytes.Clone(good)
		m[ds+offVflag] = vflagIPv6
		le.PutUint32(m[ds+offInpFlags:], le.Uint32(m[ds+offInpFlags:])|in6pV6Only)
		mw := itemAt(t, m, 47013)
		le.PutUint32(m[mw+104+offFamily:], afInet6)
		le.PutUint32(m[mw+104+offSoUID:], fixtureRunnerUID)
		binary.BigEndian.PutUint16(m[mw+offLport:], 47012)
		tb, err := ParsePcblist(m)
		if err != nil {
			t.Fatal(err)
		}
		a := netip.MustParseAddrPort("127.0.0.1:47012")
		if l := v6OnlyTrusted(m, tb, a); g.checkListener(l, a.String()) != nil {
			t.Fatalf("%s: the mapped-wildcard shape: trusting IPV6_V6ONLY refuses already (%+v): the plant shows nothing", f.name, l)
		}
		if l := FindListener(tb, a); reason(g.checkListener(l, a.String())) != ReasonForeign {
			t.Errorf("%s: uid 502's poisoned [::]:47012 beside uid 501's ::ffff:0.0.0.0:47012: %+v, %s", f.name, l, reason(g.checkListener(l, a.String())))
		}

		// XNU hands 127.0.0.1 to the exact address first.
		m = bytes.Clone(good)
		ex, wc := itemAt(t, m, 47011), itemAt(t, m, 47013)
		le.PutUint32(m[ex+104+offFamily:], afInet6)
		m[ex+offVflag] = vflagIPv6
		binary.BigEndian.PutUint16(m[wc+offLport:], 47011)
		le.PutUint32(m[wc+104+offSoUID:], fixtureRunnerUID)
		if tb, err = ParsePcblist(m); err != nil {
			t.Fatal(err)
		}
		l := FindListener(tb, netip.MustParseAddrPort("127.0.0.1:47011"))
		if r := reason(g.checkListener(l, "127.0.0.1:47011")); r != ReasonForeign {
			t.Errorf("%s: uid 502's ::ffff:127.0.0.1:47011 read as vflag 0x2 beside uid 501's 0.0.0.0: %+v, %s", f.name, l, r)
		}
	}
}

// inp_vflag 0 is a dead PCB left for the garbage collector (one failed a whole CI
// table); XNU's lookups skip it, so it must never be taken for a listener.
func TestPcblistDeadPCB(t *testing.T) {
	for _, f := range pcblistFixtures {
		good := fixture(t, f.name, f.sha256)
		want, err := ParsePcblist(good)
		if err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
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
			t.Errorf("%s: the dead PCB on 127.0.0.1:47015 (uid %d) reads as %+v, guard %s, want no listener and %s", f.name, fixtureRunnerUID, l, r, ReasonNoListen)
		}

		// The dead PCB on the exact address must not win the first precedence level.
		binary.BigEndian.PutUint16(b[it+offLport:], 47013)
		if tb, err = ParsePcblist(b); err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		l = FindListener(tb, netip.MustParseAddrPort("127.0.0.1:47013"))
		if r := reason(g.checkListener(l, "127.0.0.1:47013")); r != ReasonForeign || l.UID != fixtureForeignUID {
			t.Errorf("%s: a dead PCB of uid %d hid the listener of uid %d on 47013: %+v, %s", f.name, fixtureRunnerUID, fixtureForeignUID, l, r)
		}

		// app.discover lists no row for it, so no title fetch dials it.
		binary.BigEndian.PutUint16(b[it+offLport:], 47015)
		if tb, err = ParsePcblist(b); err != nil {
			t.Fatalf("%s: %v", f.name, err)
		}
		ds, rows, _ := discover(tb, DiscoverRequest{EngineUID: fixtureRunnerUID}, "")
		if d, ok := byPort(ds)[47015]; ok {
			t.Errorf("%s: the dead PCB is listed: %+v", f.name, d)
		}
		for i := range ds {
			ds[i].Process = "" // the recorded PIDs name nothing on this host
		}
		tf := newTitleFetch(fixtureRunnerUID, "/proc")
		var dialled func() []uint16
		tf.dial, dialled = recordDials()
		tf.titles(context.Background(), ds, rows)
		if got := dialled(); slices.Contains(got, 47015) || !slices.Contains(got, 8765) {
			t.Errorf("%s: dialled %v, want the runner's 8765 and never the dead 47015", f.name, got)
		}
	}
}

// Nothing partial is returned, so the guard refuses.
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
	// 0 is a dead PCB, skipped (TestPcblistDeadPCB); any other value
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
	for _, fam := range []uint32{1, 3, 18, 28, 31, 0x80000002, 0xffffffff} {
		mutate(fmt.Sprintf("xso_family %d", int32(fam)), func(b []byte) []byte { return put32(b, item+recOff[1]+offFamily, fam) })
		mutate(fmt.Sprintf("inp_vflag 0 with xso_family %d", int32(fam)), func(b []byte) []byte {
			b[item+offVflag] = 0
			return put32(b, item+recOff[1]+offFamily, fam)
		})
	}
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
		if (len(b)-firstItem-xinpgenLen)%itemLen != 0 {
			t.Fatalf("accepted %d bytes, not header + items + trailer", len(b))
		}
		items, dead := 0, 0
		for off := firstItem; off+itemLen <= len(b)-xinpgenLen; off += itemLen {
			items++
			if b[off+offVflag] == 0 {
				dead++
			}
		}
		if n := len(tb.TCP) + len(tb.TCP6); n != items-dead {
			t.Fatalf("%d rows from %d items, %d dead", n, items, dead)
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
