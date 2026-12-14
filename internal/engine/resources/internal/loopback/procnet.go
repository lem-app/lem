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

const stListen = 0x0A

type Socket struct {
	Addr  netip.Addr
	Port  uint16
	State uint8
	UID   uint32
	// Only darwin's table can say v6-only; /proc/net/tcp6 does not show IPV6_V6ONLY.
	V6Only bool
	// darwin only: this row's family reading cannot be wrong. Every other darwin row is read in both families.
	VflagFixed bool
	// The dial guard never reads it.
	Inode     uint64
	PID, EPID int32
	// darwin's xso_so and inp_gencnt (never reused): the program pin identifies a listening socket by them.
	Handle, Gen uint64
}

// Any malformed row fails the whole table, so the guard refuses rather than decide on a partial view.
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
		// A bad inode keeps 0 without refusing the table: only app.discover reads it, never the guard.
		if len(f) >= 10 {
			if ino, err := strconv.ParseUint(f[9], 10, 64); err == nil {
				s.Inode = ino
			}
		}
		out = append(out, s)
	}
	return out, nil
}

// The kernel prints each 32-bit word of the address in host byte order.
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

type Tables struct {
	TCP  []Socket
	TCP6 []Socket
	// pcblist_n's precedence levels are not XNU's lookup order.
	Darwin bool
}

// On darwin, procRoot "/proc" means the pcblist_n sysctl; any other root (tests only) is read as /proc.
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

// Linux lists ::ffff:127.0.0.1 and ::ffff:0.0.0.0 sockets in tcp6 and delivers IPv4 to them.
func dualStack(s Socket) bool {
	return !s.V6Only && (s.Addr == any6 || s.Addr == mapped127 || s.Addr == mapped0)
}

// The levels follow Linux's listener lookup: exact address, that family's wildcard, then dual-stack tcp6 for IPv4.
// On darwin XNU's order differs and another user can hold vflag flipped, so a second, widened reading
// must agree on one UID: it can refuse a dial, never allow one.
func FindListener(t Tables, a netip.AddrPort) Listener {
	l, _ := findListener(t, a)
	return l
}

// On darwin, the rows of both readings, so the program check sees every socket that could take the dial.
func findListener(t Tables, a netip.AddrPort) (Listener, []Socket) {
	l, rows := findLevels(t, a)
	if !t.Darwin {
		return l, rows
	}
	w, wrows := findLevels(bothFamilies(t), a)
	return agree(l, rows, w, wrows)
}

func agree(l Listener, rows []Socket, w Listener, wrows []Socket) (Listener, []Socket) {
	switch {
	case !w.Found:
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
