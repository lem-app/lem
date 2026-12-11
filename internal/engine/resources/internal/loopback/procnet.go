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
	"encoding/binary"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// stListen is the TCP_LISTEN state as /proc/net/tcp prints it.
const stListen = 0x0A

// Socket is one row of /proc/net/tcp or /proc/net/tcp6.
type Socket struct {
	Addr  netip.Addr
	Port  uint16
	State uint8
	UID   uint32
	// V6Only marks a tcp6 row read as v6-only. Only darwin's table says so
	// (inp_vflag 0x2 without 0x1), and only FindListener's first reading
	// believes it; /proc/net/tcp6 does not show IPV6_V6ONLY, so a Linux row
	// is always false.
	V6Only bool
	// VflagFixed (darwin only) marks a tcp row whose family reading cannot
	// be wrong: an AF_INET socket read as 0x1 (ParsePcblist). Every other
	// darwin row, every tcp6 row included whatever this field says, is
	// read in both families by FindListener. Linux rows do not use it.
	VflagFixed bool
	// Inode is the socket's inode, /proc/net/tcp*'s tenth field (0 when the
	// row has none): app.discover matches it in /proc/<pid>/fd for a
	// process name (discover.go), and a title is kept only if the port's
	// row after the answer has a scanned inode (title.go). The guard does
	// not read it.
	Inode uint64
	// PID and EPID are darwin's so_last_pid and so_e_pid (0 elsewhere):
	// app.discover's process name and its own sockets. The guard does not
	// read them.
	PID, EPID int32
	// Handle and Gen are darwin's xso_so (the kernel's obfuscated socket
	// handle, the same value proc_info reports as soi_so) and inp_gencnt
	// (the PCB's generation, never reused) (0 elsewhere): the program pin
	// identifies a listening socket by them (program.go).
	Handle, Gen uint64
}

// ParseProcNet parses a /proc/net/tcp (v6=false) or tcp6 (v6=true) table.
// The format is strict: a header line beginning "sl", then rows of at
// least eight fields. Any malformed row fails the whole table, so the dial
// guard refuses rather than decide on a partial view.
func ParseProcNet(data []byte, v6 bool) ([]Socket, error) {
	lines := strings.Split(string(data), "\n")
	if len(lines) == 0 || !strings.HasPrefix(strings.TrimSpace(lines[0]), "sl") {
		return nil, fmt.Errorf("procnet: no header")
	}
	var out []Socket
	for _, l := range lines[1:] {
		if strings.TrimSpace(l) == "" {
			continue
		}
		f := strings.Fields(l)
		if len(f) < 8 || !strings.HasSuffix(f[0], ":") {
			return nil, fmt.Errorf("procnet: malformed row %q", l)
		}
		addr, port, err := parseHexAddrPort(f[1], v6)
		if err != nil {
			return nil, err
		}
		if _, _, err := parseHexAddrPort(f[2], v6); err != nil {
			return nil, err
		}
		st, err := strconv.ParseUint(f[3], 16, 8)
		if err != nil || len(f[3]) != 2 {
			return nil, fmt.Errorf("procnet: state %q", f[3])
		}
		uid, err := strconv.ParseUint(f[7], 10, 32)
		if err != nil {
			return nil, fmt.Errorf("procnet: uid %q", f[7])
		}
		s := Socket{Addr: addr, Port: port, State: uint8(st), UID: uint32(uid)}
		// The inode is read only for app.discover's process names: a row
		// without one, or with one that does not parse, keeps 0 and the
		// table is not refused for it (the guard never reads it).
		if len(f) >= 10 {
			if ino, err := strconv.ParseUint(f[9], 10, 64); err == nil {
				s.Inode = ino
			}
		}
		out = append(out, s)
	}
	return out, nil
}

// parseHexAddrPort decodes "0100007F:1F90". The kernel prints each 32-bit
// word of the address in host byte order.
func parseHexAddrPort(s string, v6 bool) (netip.Addr, uint16, error) {
	a, p, ok := strings.Cut(s, ":")
	want := 8
	if v6 {
		want = 32
	}
	if !ok || len(a) != want || len(p) != 4 {
		return netip.Addr{}, 0, fmt.Errorf("procnet: address %q", s)
	}
	port, err := strconv.ParseUint(p, 16, 16)
	if err != nil {
		return netip.Addr{}, 0, fmt.Errorf("procnet: port %q", p)
	}
	var b [16]byte
	for i := 0; i < want/8; i++ {
		w, err := strconv.ParseUint(a[8*i:8*i+8], 16, 32)
		if err != nil {
			return netip.Addr{}, 0, fmt.Errorf("procnet: address %q", a)
		}
		binary.NativeEndian.PutUint32(b[4*i:], uint32(w))
	}
	if v6 {
		return netip.AddrFrom16(b), uint16(port), nil
	}
	return netip.AddrFrom4([4]byte(b[:4])), uint16(port), nil
}

// Tables is the pair of listener tables a lookup reads.
type Tables struct {
	TCP  []Socket
	TCP6 []Socket
	// Darwin marks a table from pcblist_n (ParsePcblist), whose precedence
	// levels are not XNU's lookup order (FindListener).
	Darwin bool
}

// ReadTables reads <procRoot>/net/tcp and tcp6. A missing tcp6 (IPv6
// disabled) is an empty table; any other error fails.
//
// On darwin the system's tables, procRoot "/proc", come from the
// net.inet.tcp.pcblist_n sysctl instead (ParsePcblist); another procRoot
// is still read as a /proc directory, which only tests supply.
func ReadTables(procRoot string) (Tables, error) {
	if procRoot == "/proc" {
		if t, ok, err := systemTables(); ok {
			return t, err
		}
	}
	var t Tables
	b, err := os.ReadFile(filepath.Join(procRoot, "net", "tcp"))
	if err != nil {
		return t, err
	}
	if t.TCP, err = ParseProcNet(b, false); err != nil {
		return t, err
	}
	b, err = os.ReadFile(filepath.Join(procRoot, "net", "tcp6"))
	if os.IsNotExist(err) {
		return t, nil
	}
	if err != nil {
		return t, err
	}
	t.TCP6, err = ParseProcNet(b, true)
	return t, err
}

// Listener is the result of a lookup: no matching row (Found false), one
// UID, or several different UIDs at the winning level (Ambiguous).
type Listener struct {
	Found     bool
	UID       uint32
	Ambiguous bool
}

var (
	any4      = netip.IPv4Unspecified()
	any6      = netip.IPv6Unspecified()
	mapped127 = netip.MustParseAddr("::ffff:127.0.0.1")
	mapped0   = netip.MustParseAddr("::ffff:0.0.0.0")
)

// dualStack matches the tcp6 rows that can serve an IPv4 dial: a
// dual-stack [::], or an AF_INET6 socket bound to ::ffff:127.0.0.1 or
// ::ffff:0.0.0.0 (Linux lists both in tcp6; it delivers IPv4 to both), but
// not a row read as v6-only (darwin's inp_vflag 0x2).
func dualStack(s Socket) bool {
	return !s.V6Only && (s.Addr == any6 || s.Addr == mapped127 || s.Addr == mapped0)
}

// FindListener applies the §4.2 row-matching rule for a dial to a. Only
// LISTEN rows on a's port count, and the first precedence level with a
// match wins:
//
//  1. a row with exactly a, in the table for a's family;
//  2. that family's wildcard (0.0.0.0 in tcp, :: in tcp6);
//  3. only for IPv4: tcp6 rows that serve IPv4 (dualStack), because a
//     dual-stack [::]:P socket serves 127.0.0.1:P but appears only in tcp6.
//
// Several rows at the winning level with different UIDs (SO_REUSEPORT)
// are ambiguous. That is Linux's whole rule: its listener lookup follows
// these levels (exact IPv4, then AF_INET, then AF_INET6 wildcards), and a
// reuseport group is one UID.
//
// A darwin table (Tables.Darwin) adds one: for an IPv4 dial, a winner is
// ambiguous when any row at the two wildcard levels that serves IPv4 has
// another UID, whichever level won. XNU's order among wildcard sockets is
// not the table's (an AF_INET6 socket on ::ffff:0.0.0.0 is a tcp row at
// level 2 but competes with [::]), and another user may join a wildcard
// port with SO_REUSEPORT (review macos-runtime-1 N1). The first reading
// ignores a [::] read as v6-only there (review V1); the second counts it,
// because no darwin row shows that a socket truly is v6-only. On Linux
// the check would be only a lever against the app: XNU's order is not
// Linux's, and /proc/net/tcp6 cannot tell a v6-only [::] apart.
//
// A darwin table is also read a second time, widened (bothFamilies):
// every row but an AF_INET socket's may be another user's socket whose
// vflag is not what the kernel delivers by. Its owner can hold it flipped
// for the whole read with a failing bind() (XNU's tcp6_usr_bind writes
// vflag, then waits for the lock the sysctl holds), and can leave a
// socket with IPV6_V6ONLY holding vflag 0x3, which takes IPv4, for good
// (ADR-0008 §15). The result is the first reading's only when the widened
// reading finds the same single UID; otherwise it is ambiguous, and a dial
// is refused. So the second reading can refuse a dial, never allow one.
// Its cost: another user's AF_INET6 listener on [::]:P, a true v6-only one
// included, refuses an IPv4 dial to this user's app on P.
func FindListener(t Tables, a netip.AddrPort) Listener {
	l, _ := findListener(t, a)
	return l
}

// findListener is FindListener, also returning the rows of the winning
// level (app.discover reads their inode or PID; the guard's program check
// resolves each). On darwin those are the rows of both readings, so the
// program check sees every socket either reading says could take the dial.
func findListener(t Tables, a netip.AddrPort) (Listener, []Socket) {
	l, rows := findLevels(t, a)
	if !t.Darwin {
		return l, rows
	}
	w, wrows := findLevels(bothFamilies(t), a)
	return agree(l, rows, w, wrows)
}

// agree is the result of two readings of one darwin table, the second a
// superset of the first: the first reading's when both find one and the
// same UID, with the rows of both; otherwise ambiguous.
func agree(l Listener, rows []Socket, w Listener, wrows []Socket) (Listener, []Socket) {
	switch {
	case !w.Found: // the widened table holds every row of t
	case !l.Found:
		l, rows = Listener{Found: true, UID: w.UID, Ambiguous: true}, wrows
	case w.UID != l.UID || w.Ambiguous:
		l.Ambiguous = true
	default:
		for _, s := range wrows {
			if !slices.Contains(rows, s) {
				rows = append(rows, s)
			}
		}
	}
	return l, rows
}

// bothFamilies is a darwin table in which every tcp6 row, and every tcp
// row that is not VflagFixed, is also read in the other family, with
// V6Only false: a tcp row a.b.c.d also as the tcp6 row ::a.b.c.d (the
// 16-byte field with the v4 address in its last 4 bytes, the rest zero),
// a tcp6 row also as the tcp row of its last 4 bytes. A [::] read as
// v6-only (0x2) or as a tcp 0.0.0.0 (0x1) is then also the [::] that
// serves both.
func bothFamilies(t Tables) Tables {
	w := Tables{TCP: slices.Clone(t.TCP), TCP6: slices.Clone(t.TCP6), Darwin: t.Darwin}
	for i, s := range t.TCP6 {
		w.TCP6[i].V6Only = false
		a := s.Addr.As16()
		s.Addr, s.V6Only = netip.AddrFrom4([4]byte(a[12:])), false
		w.TCP = append(w.TCP, s)
	}
	for _, s := range t.TCP {
		if !s.VflagFixed && s.Addr.Is4() {
			var a [16]byte
			v4 := s.Addr.As4()
			copy(a[12:], v4[:])
			s.Addr = netip.AddrFrom16(a)
			w.TCP6 = append(w.TCP6, s)
		}
	}
	return w
}

// findLevels is the level rule over one reading of the tables.
func findLevels(t Tables, a netip.AddrPort) (Listener, []Socket) {
	addr := a.Addr()
	fam, wildcard := t.TCP, any4
	if addr.Is6() {
		fam, wildcard = t.TCP6, any6
	}
	levels := []func(Socket) bool{
		func(s Socket) bool { return s.Addr == addr },
		func(s Socket) bool { return s.Addr == wildcard },
	}
	tables := [][]Socket{fam, fam}
	if addr.Is4() {
		levels = append(levels, dualStack)
		tables = append(tables, t.TCP6)
	}
	for i, match := range levels {
		var l Listener
		var rows []Socket
		for _, s := range tables[i] {
			if s.State != stListen || s.Port != a.Port() || !match(s) {
				continue
			}
			if l.Found && s.UID != l.UID {
				l.Ambiguous = true
			}
			l.Found, l.UID = true, s.UID
			rows = append(rows, s)
		}
		if l.Found {
			if t.Darwin && addr.Is4() && wildcardOther(t, a.Port(), l.UID) {
				l.Ambiguous = true
			}
			return l, rows
		}
	}
	return Listener{}, nil
}

// wildcardOther reports a LISTEN row on port at an IPv4 dial's wildcard
// levels that serves IPv4 (0.0.0.0 in tcp, dualStack in tcp6) and whose
// UID is not uid.
func wildcardOther(t Tables, port uint16, uid uint32) bool {
	for _, x := range []struct {
		rows  []Socket
		match func(Socket) bool
	}{{t.TCP, func(s Socket) bool { return s.Addr == any4 }}, {t.TCP6, dualStack}} {
		for _, s := range x.rows {
			if s.State == stListen && s.Port == port && x.match(s) && s.UID != uid {
				return true
			}
		}
	}
	return false
}
