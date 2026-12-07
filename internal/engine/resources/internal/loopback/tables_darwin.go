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
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/unix"
)

// sysctl is the standard library's sysctl(3). x/sys/unix exposes only
// SysctlRaw, which reads into exactly the size the kernel estimated a
// moment before; the buffer here must be able to grow. syscall keeps this
// symbol and its signature for golang.org/x/net/route, which links it the
// same way (syscall/linkname_bsd.go: "Do not remove or change the type
// signature").
//
//go:linkname sysctl syscall.sysctl
func sysctl(mib []int32, old *byte, oldlen *uintptr, new *byte, newlen uintptr) error

const (
	pcblistName = "net.inet.tcp.pcblist_n"
	// pcblistMax bounds the buffer: 64 MiB is about 100 000 TCP PCBs of
	// 616 bytes.
	pcblistMax = 64 << 20
)

// systemTables reads the listener tables from the net.inet.tcp.pcblist_n
// sysctl, which an unprivileged process may read in full, every user's
// sockets included (ADR-0008 §6.6.1), and parses them (ParsePcblist). ok
// is always true on darwin: there is no /proc to fall back to.
func systemTables() (t Tables, ok bool, err error) {
	buf, err := readPcblist(0)
	if err != nil {
		return Tables{}, true, err
	}
	t, err = ParsePcblist(buf)
	return t, true, err
}

// readPcblist reads the sysctl into a buffer of the kernel's estimate (or
// of initial bytes, for tests), doubling it on ENOMEM, which means sockets
// were opened since the estimate: a local user opening sockets cannot make
// the read fail by outpacing a fixed headroom (review macos-runtime-1 N3).
// Past pcblistMax, or on any other error, it fails, and the guard refuses.
func readPcblist(initial int) ([]byte, error) {
	mib, err := nameToMIB(pcblistName)
	if err != nil {
		return nil, fmt.Errorf("sysctl %s: %w", pcblistName, err)
	}
	n := uintptr(initial)
	if n == 0 {
		if err := sysctl(mib, nil, &n, nil, 0); err != nil {
			return nil, fmt.Errorf("sysctl %s: %w", pcblistName, err)
		}
	}
	for size := max(int(n), 8); size <= pcblistMax; size *= 2 {
		buf := make([]byte, size)
		got := uintptr(size)
		err := sysctl(mib, &buf[0], &got, nil, 0)
		if errors.Is(err, unix.ENOMEM) {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("sysctl %s: %w", pcblistName, err)
		}
		return buf[:got], nil
	}
	return nil, fmt.Errorf("sysctl %s: more than %d bytes", pcblistName, pcblistMax)
}

// processName is app.discover's process name on darwin: the p_comm of
// process pid, from the kern.proc.pid sysctl (an unprivileged read), only
// when the process's real and effective UID are both uid, the engine's.
// p_comm is the executable's name, at most 16 bytes; no arguments, path
// or environment are read. ok is false when there is none.
func processName(pid int32, uid uint32) (string, bool) {
	if pid <= 0 {
		return "", false
	}
	k, err := unix.SysctlKinfoProc("kern.proc.pid", int(pid))
	if err != nil || k == nil || k.Proc.P_pid != pid {
		return "", false
	}
	if k.Eproc.Ucred.Uid != uid || k.Eproc.Pcred.P_ruid != uid {
		return "", false
	}
	var b []byte
	for _, c := range k.Proc.P_comm {
		if c == 0 {
			break
		}
		b = append(b, byte(c))
	}
	return cleanName(b)
}

// pidProgram is the program of process pid on darwin (program.go): its
// executable's path and arguments from the kern.procargs2 sysctl, which an
// unprivileged process may read for its own user's processes, only when
// the process's real and effective UID are both uid, the engine's. Any
// failure is an error, and the guests of the app fail closed.
func pidProgram(pid int32, uid uint32) (string, []byte, error) {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", int(pid))
	if err != nil || k == nil || k.Proc.P_pid != pid {
		return "", nil, fmt.Errorf("kern.proc.pid %d: %v", pid, err)
	}
	if k.Eproc.Ucred.Uid != uid || k.Eproc.Pcred.P_ruid != uid {
		return "", nil, errors.New("not the engine's user's process")
	}
	b, err := unix.SysctlRaw("kern.procargs2", int(pid))
	if err != nil {
		return "", nil, fmt.Errorf("kern.procargs2 %d: %w", pid, err)
	}
	return ParseProcargs2(b)
}

// nameToMIB is sysctlnametomib(3): the magic OID 0.3 translates a name.
func nameToMIB(name string) ([]int32, error) {
	var buf [unix.CTL_MAXNAME + 2]int32
	n := uintptr(unix.CTL_MAXNAME) * unsafe.Sizeof(buf[0])
	b := []byte(name)
	if err := sysctl([]int32{0, 3}, (*byte)(unsafe.Pointer(&buf[0])), &n, &b[0], uintptr(len(b))); err != nil {
		return nil, err
	}
	return buf[:n/unsafe.Sizeof(buf[0])], nil
}
