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

// XNU's pcblist_n structs are private and #pragma pack(4): the offsets are measured, not promised,
// so the parser accepts only the measured shape and fails closed (the app is unavailable, never unguarded).

const (
	xinpgenLen = 24

	kindSocket = 0x01
	kindRcvbuf = 0x02
	kindSndbuf = 0x04
	kindStats  = 0x08
	kindInpcb  = 0x10
	kindTcpcb  = 0x20

	// xinpcb_n
	offLport = 18 // network byte order
	offGen   = 28
	offVflag = 44
	offLaddr = 64
	// xsocket_n
	offXsoSo    = 8
	offProtocol = 36
	offFamily   = 40
	offSoUID    = 64
	offLastPID  = 68
	offEPID     = 72
	// xtcpcb_n
	offTState = 36

	vflagIPv4 = 0x1
	vflagIPv6 = 0x2

	afUnspec = 0 // a user-space (Skywalk) item
	afInet   = 2
	afInet6  = 30 // AF_INET6 on darwin

	ipprotoTCP   = 6
	tcpsListen   = 1
	tcpsTimeWait = 10 // equal to /proc's LISTEN (0x0A)

	// XNU's state numbers are not /proc's, so they are translated, never copied.
	stNotListen = 0
)

// Each record is {u32 len, u32 kind}, padded to a multiple of 8; an item is 616 bytes.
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

// An AF_INET6 socket's vflag is not trusted: its owner can flip it during the read with a failing
// bind(), so FindListener reads such rows in both families. xig_count is not read: the kernel
// counts PCBs it may then skip.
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
		case v6:
			t.TCP6 = append(t.TCP6, s)
		default:
			t.TCP = append(t.TCP, s)
		}
		off = next
	}
}

// vflag 0 is a PCB being torn down (the sysctl takes no socket lock); XNU's lookups skip it, so
// it gives no row instead of failing the table.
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
	// 0 is a user-space item's: xso_family is filled only for a kernel socket.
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
		s.V6Only = vflag&vflagIPv4 == 0 // never trusted (FindListener)
	default:
		return Socket{}, false, false, 0, fmt.Errorf("pcblist: inp_vflag %#x", vflag)
	}
	s.VflagFixed = vflag == vflagIPv4 && fam == afInet
	return s, v6, false, off, nil
}
