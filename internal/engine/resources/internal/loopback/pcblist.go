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
)

// The macOS listener table: the net.inet.tcp.pcblist_n sysctl (ADR-0008
// §6.6.1). This file is the parser, built on every platform so the Linux
// lanes test it against buffers recorded on macOS 15.8.2 and 26.7.2
// (testdata/); only the sysctl read is darwin-only (tables_darwin.go).
//
// The structs are XNU's xinpgen, xinpcb_n, xsocket_n, xsockbuf_n,
// xsockstat_n and xtcpcb_n. They are private (#ifdef PRIVATE, absent from
// the SDK) and #pragma pack(4), so the offsets below are Lem's own
// constants, measured on both versions. The layout is not promised, so
// the parser accepts exactly the measured shape and fails closed on
// anything else: the guard then refuses ("listener check failed"), and an
// app is unavailable, never unguarded.

const (
	xinpgenLen = 24 // xig_len of the header and of the trailer

	kindSocket = 0x01 // XSO_SOCKET
	kindRcvbuf = 0x02 // XSO_RCVBUF
	kindSndbuf = 0x04 // XSO_SNDBUF
	kindStats  = 0x08 // XSO_STATS
	kindInpcb  = 0x10 // XSO_INPCB
	kindTcpcb  = 0x20 // XSO_TCPCB

	// xinpcb_n
	offLport = 18 // u_short inp_lport, network byte order
	offGen   = 28 // inp_gen_t inp_gencnt, after u_int64_t inp_ppcb at 20
	offVflag = 44 // u_char inp_vflag (the next byte is inp_ip_ttl)
	offLaddr = 64 // 16 bytes; an IPv4 address is the last 4
	// xsocket_n
	offXsoSo    = 8  // u_int64_t xso_so, after xso_len and xso_kind
	offProtocol = 36 // int xso_protocol
	offFamily   = 40 // int xso_family
	offSoUID    = 64 // uid_t so_uid
	offLastPID  = 68 // pid_t so_last_pid, after so_uid (app.discover only)
	offEPID     = 72 // pid_t so_e_pid (app.discover only)
	// xtcpcb_n
	offTState = 36 // int t_state

	vflagIPv4 = 0x1 // INP_IPV4
	vflagIPv6 = 0x2 // INP_IPV6

	afUnspec = 0  // xso_family of a user-space (Skywalk) item
	afInet   = 2  // AF_INET
	afInet6  = 30 // AF_INET6 on darwin

	ipprotoTCP   = 6
	tcpsListen   = 1  // TCPS_LISTEN
	tcpsTimeWait = 10 // TCPS_TIME_WAIT, the last state; equal to /proc's LISTEN (0x0A)

	// stNotListen is what a darwin row that is not LISTEN gets: XNU's state
	// numbers are not /proc's (TCPS_TIME_WAIT is 10, /proc's LISTEN is
	// 0x0A), so they are translated, never copied.
	stNotListen = 0
)

// pcbRecords is the one item shape the kernel produces, in its order:
// each record starts {u32 len, u32 kind} and is followed by padding to a
// multiple of 8 (ROUNDUP64). An item is 616 bytes.
var pcbRecords = [...]struct {
	kind, len uint32
}{
	{kindInpcb, 104},
	{kindSocket, 104},
	{kindRcvbuf, 32},
	{kindSndbuf, 32},
	{kindStats, 136},
	{kindTcpcb, 204},
}

var le = binary.LittleEndian

func roundup8(n int) int { return (n + 7) &^ 7 }

func knownKind(k uint32) bool {
	for _, r := range pcbRecords {
		if r.kind == k {
			return true
		}
	}
	return false
}

// ParsePcblist parses a net.inet.tcp.pcblist_n buffer into the same
// Tables as /proc/net/tcp and tcp6, so FindListener and the guard apply
// unchanged. inp_vflag decides the table: 0x1 is a TCP row whose address
// is the field's last 4 bytes; 0x2 and 0x3 (a dual-stack socket) are TCP6
// rows, where Linux puts a dual-stack socket too, and a 0x2 row is
// V6Only. The UID is so_uid; a row is LISTEN when t_state is TCPS_LISTEN.
// The result is marked Darwin, for FindListener's cross-level rule.
//
// A row's vflag is VflagFixed only for an AF_INET socket (xso_family 2,
// fixed at socket()) read as 0x1: XNU sets it once in tcp_attach and
// clears it only at detach. An AF_INET6 socket's vflag is not trusted,
// with or without IPV6_V6ONLY: its owner can flip it for the length of the
// read with a failing bind(), or leave it at odds with IPV6_V6ONLY for
// good (ADR-0008 §15, "a foreign socket's inp_vflag"), so FindListener
// reads every such row in both families.
//
// It fails, and the whole table with it, on: a header whose xig_len is not
// 24; a record whose kind is unknown, out of the item's order or whose
// length differs from its kind's; a record past the end of the buffer; an
// incomplete item; a missing trailing xinpgen, or bytes after it; and an
// inp_vflag, xso_protocol, xso_family or t_state outside what a TCP PCB
// can have. An item whose inp_vflag is 0, a dead PCB that no lookup
// matches, gives no row (parsePcb).
// xig_count is not read: the kernel counts PCBs it may then skip.
func ParsePcblist(b []byte) (Tables, error) {
	if len(b) < xinpgenLen {
		return Tables{}, fmt.Errorf("pcblist: %d bytes, shorter than the header", len(b))
	}
	if l := le.Uint32(b); l != xinpgenLen {
		return Tables{}, fmt.Errorf("pcblist: header xig_len %d, want %d", l, xinpgenLen)
	}
	t := Tables{Darwin: true}
	off := roundup8(xinpgenLen)
	for {
		if off+8 > len(b) {
			return Tables{}, fmt.Errorf("pcblist: no trailing xinpgen at %d", off)
		}
		if le.Uint32(b[off:]) == xinpgenLen {
			if off+xinpgenLen != len(b) {
				return Tables{}, fmt.Errorf("pcblist: %d bytes after the trailing xinpgen", len(b)-off-xinpgenLen)
			}
			return t, nil
		}
		s, v6, dead, next, err := parsePcb(b, off)
		if err != nil {
			return Tables{}, err
		}
		switch {
		case dead:
			// No row: no connection can reach it (parsePcb).
		case v6:
			t.TCP6 = append(t.TCP6, s)
		default:
			t.TCP = append(t.TCP, s)
		}
		off = next
	}
}

// parsePcb parses the item at off: the six records of pcbRecords, in order.
// dead reports an item whose inp_vflag is 0, neither INP_IPV4 nor
// INP_IPV6: a PCB being torn down, whose state check the sysctl passed
// just before in_pcbdetach or in6_pcbdetach cleared its vflag (the sysctl
// takes no socket lock). XNU's IPv4 and IPv6 lookups
// (in_pcblookup_hash_locked, in6_pcblookup_hash_locked) skip a PCB without
// their family's bit, so no connection can reach it: it is no listener,
// the user's or anyone's, and gives no row. Its records are checked as
// any item's. A macOS runner showed one (the whole table failed, and
// discovery with it); any other inp_vflag outside 0x1-0x3 still fails.
func parsePcb(b []byte, off int) (s Socket, v6, dead bool, next int, err error) {
	var rec [len(pcbRecords)][]byte
	for i, want := range pcbRecords {
		if off+8 > len(b) {
			return Socket{}, false, false, 0, fmt.Errorf("pcblist: item cut short at %d", off)
		}
		l, k := le.Uint32(b[off:]), le.Uint32(b[off+4:])
		switch {
		case k != want.kind && !knownKind(k):
			return Socket{}, false, false, 0, fmt.Errorf("pcblist: unknown record kind %#x at %d", k, off)
		case k != want.kind:
			return Socket{}, false, false, 0, fmt.Errorf("pcblist: record kind %#x at %d, want %#x", k, off, want.kind)
		case l != want.len:
			return Socket{}, false, false, 0, fmt.Errorf("pcblist: record kind %#x at %d has length %d, want %d (layout changed?)", k, off, l, want.len)
		}
		end := off + roundup8(int(l))
		if end > len(b) {
			return Socket{}, false, false, 0, fmt.Errorf("pcblist: record kind %#x at %d runs past the buffer", k, off)
		}
		rec[i] = b[off : off+int(l)]
		off = end
	}
	inp, so, tcp := rec[0], rec[1], rec[5]
	if p := int32(le.Uint32(so[offProtocol:])); p != ipprotoTCP {
		return Socket{}, false, false, 0, fmt.Errorf("pcblist: xso_protocol %d, want %d", p, ipprotoTCP)
	}
	// 0 is a user-space item's (xso_family is filled only for a kernel
	// socket); anything else is not a TCP PCB's.
	fam := int32(le.Uint32(so[offFamily:]))
	if fam != afUnspec && fam != afInet && fam != afInet6 {
		return Socket{}, false, false, 0, fmt.Errorf("pcblist: xso_family %d", fam)
	}
	st := int32(le.Uint32(tcp[offTState:]))
	if st < 0 || st > tcpsTimeWait {
		return Socket{}, false, false, 0, fmt.Errorf("pcblist: t_state %d", st)
	}
	s = Socket{Port: binary.BigEndian.Uint16(inp[offLport:]), UID: le.Uint32(so[offSoUID:]), State: stNotListen,
		PID: int32(le.Uint32(so[offLastPID:])), EPID: int32(le.Uint32(so[offEPID:])),
		Handle: le.Uint64(so[offXsoSo:]), Gen: le.Uint64(inp[offGen:])}
	if st == tcpsListen {
		s.State = stListen
	}
	vflag := inp[offVflag]
	switch vflag {
	case 0:
		return Socket{}, false, true, off, nil
	case vflagIPv4:
		s.Addr = netip.AddrFrom4([4]byte(inp[offLaddr+12 : offLaddr+16]))
	case vflagIPv6, vflagIPv4 | vflagIPv6:
		s.Addr, v6 = netip.AddrFrom16([16]byte(inp[offLaddr:offLaddr+16])), true
		s.V6Only = vflag&vflagIPv4 == 0 // 0x2 as read; never trusted (FindListener)
	default:
		return Socket{}, false, false, 0, fmt.Errorf("pcblist: inp_vflag %#x", vflag)
	}
	s.VflagFixed = vflag == vflagIPv4 && fam == afInet
	return s, v6, false, off, nil
}
