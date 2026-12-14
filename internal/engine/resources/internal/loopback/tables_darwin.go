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
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strconv"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// The standard library's sysctl, linked by name: x/sys has only SysctlRaw, whose buffer cannot
// grow. x/net/route links it the same way, which keeps its signature stable.
//
//go:linkname sysctl syscall.sysctl
func sysctl(mib []int32, old *byte, oldlen *uintptr, new *byte, newlen uintptr) error

const (
	pcblistName = "net.inet.tcp.pcblist_n"
	pcblistMax  = 64 << 20
)

// Any unprivileged process may read every user's sockets here; darwin has no /proc fallback.
func systemTables() (t Tables, ok bool, err error) {
	buf, err := readPcblist(0)
	if err != nil {
		return Tables{}, true, err
	}
	t, err = ParsePcblist(buf)
	return t, true, err
}

// Grows on ENOMEM, so a local user opening sockets cannot make the read fail by outpacing a
// fixed headroom.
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

// Only when the real and effective UID are the engine's; p_comm only, no arguments, path or environment.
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

// proc_info(2), the call under libproc (bsd/sys/proc_info.h).
const (
	procInfoCallPIDInfo  = 2
	procPIDVnodePathInfo = 9
	procPIDPathInfo      = 11
	pathInfoSize         = 4096
	// Two vnode_info_path (cwd, then root), each a vnode_info (152 bytes) and a 1024-byte path.
	vnodePathInfoSize = 2 * (vnodeInfoSize + maxPathLen)
	vnodeInfoSize     = 152
	maxPathLen        = 1024
)

const (
	procInfoCallPIDFDInfo = 3
	procPIDListFDs        = 1
	procPIDFDSocketInfo   = 3
	fdInfoSize            = 8
	fdTypeSocket          = 2
	// struct socket_fdinfo: proc_fileinfo (24), then socket_info: soi_so at 160, soi_kind at 256,
	// soi_proto at 264 (tcp_sockinfo: insi_gencnt at +8, tcpsi_state at +80). The kernel refuses a
	// buffer smaller than the whole struct.
	socketFDInfoBuf = 2048
	offSoiSo        = 160
	offSoiProtocol  = 180
	offSoiKind      = 256
	offInsiGencnt   = 264 + 8
	offTcpsiState   = 264 + 80
	socketFDInfoMin = offTcpsiState + 4
	sockinfoTCP     = 2
	tsiListen       = 1
)

func procInfoCall(call int, pid int32, flavor int, arg uint64, buf []byte) (int, error) {
	var p unsafe.Pointer
	if len(buf) > 0 {
		p = unsafe.Pointer(&buf[0])
	}
	r, _, e := syscall.Syscall6(unix.SYS_PROC_INFO, uintptr(call), uintptr(pid), uintptr(flavor), uintptr(arg),
		uintptr(p), uintptr(len(buf)))
	if e != 0 {
		return 0, e
	}
	return int(r), nil
}

func procInfo(pid int32, flavor int, buf []byte) (int, error) {
	return procInfoCall(procInfoCallPIDInfo, pid, flavor, 0, buf)
}

// Sockets are matched by handle and generation, not address (an AF_INET6 socket on ::ffff:0.0.0.0
// sits in the IPv4 table). Ascending PID order makes the first holder the lowest PID; a socket not
// found or a failed read is an error.
func socketHolders(uid uint32, rows []Socket) ([]int32, error) {
	want := map[uint64]uint64{}
	for _, s := range rows {
		if s.Handle == 0 || s.Gen == 0 {
			return nil, errors.New("a listening socket without a handle")
		}
		want[s.Handle] = s.Gen
	}
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.uid", int(uid))
	if err != nil {
		return nil, fmt.Errorf("kern.proc.uid: %w", err)
	}
	if len(procs) > maxProcs {
		return nil, errors.New("past the scan's bounds")
	}
	pids := make([]int32, 0, len(procs))
	for _, k := range procs {
		if k.Eproc.Ucred.Uid == uid && k.Eproc.Pcred.P_ruid == uid && k.Proc.P_pid > 0 {
			pids = append(pids, k.Proc.P_pid)
		}
	}
	slices.Sort(pids)
	found := map[uint64]bool{}
	var holders []int32
	budget := maxFDs
	fb := make([]byte, socketFDInfoBuf)
	ne := binary.NativeEndian
	for _, pid := range pids {
		if len(found) == len(want) {
			break
		}
		n, err := procInfo(pid, procPIDListFDs, nil)
		if err != nil || n <= 0 {
			continue
		}
		if n > budget*fdInfoSize {
			return nil, errors.New("past the scan's bounds")
		}
		lb := make([]byte, n)
		n, err = procInfo(pid, procPIDListFDs, lb)
		if err != nil {
			continue
		}
		hit := false
		for i := 0; i+fdInfoSize <= n && len(found) < len(want); i += fdInfoSize {
			budget--
			if budget < 0 {
				return nil, errors.New("past the scan's bounds")
			}
			fd := int32(ne.Uint32(lb[i:]))
			if ne.Uint32(lb[i+4:]) != fdTypeSocket {
				continue
			}
			clear(fb)
			m, err := procInfoCall(procInfoCallPIDFDInfo, pid, procPIDFDSocketInfo, uint64(fd), fb)
			if err != nil || m < socketFDInfoMin {
				continue
			}
			so := ne.Uint64(fb[offSoiSo:])
			gen, ok := want[so]
			if !ok || found[so] {
				continue
			}
			if ne.Uint32(fb[offSoiKind:]) != sockinfoTCP || ne.Uint32(fb[offSoiProtocol:]) != ipprotoTCP ||
				ne.Uint32(fb[offTcpsiState:]) != tsiListen || ne.Uint64(fb[offInsiGencnt:]) != gen {
				continue // a handle reused by another socket
			}
			found[so] = true
			hit = true
		}
		if hit {
			holders = append(holders, pid)
		}
	}
	if len(found) != len(want) {
		return nil, fmt.Errorf("%d of %d listening sockets held by the engine's user", len(found), len(want))
	}
	return holders, nil
}

func cString(b []byte) (string, bool) {
	i := bytes.IndexByte(b, 0)
	if i <= 0 {
		return "", false
	}
	return string(b[:i]), true
}

func ownProcess(pid int32, uid uint32) (string, error) {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", int(pid))
	if err != nil || k == nil || k.Proc.P_pid != pid {
		return "", fmt.Errorf("kern.proc.pid %d: %v", pid, err)
	}
	if k.Eproc.Ucred.Uid != uid || k.Eproc.Pcred.P_ruid != uid {
		return "", errors.New("not the engine's user's process")
	}
	return startOf(k), nil
}

func startOf(k *unix.KinfoProc) string {
	return strconv.FormatInt(k.Proc.P_starttime.Sec, 10) + "." + strconv.Itoa(int(k.Proc.P_starttime.Usec))
}

// The start time is read again after the reads, so a reused PID is not taken for the process;
// any failure fails the app's guests closed.
func pidProgram(pid int32, uid uint32) (identity, error) {
	start, err := ownProcess(pid, uid)
	if err != nil {
		return identity{}, err
	}
	pb := make([]byte, pathInfoSize)
	if _, err := procInfo(pid, procPIDPathInfo, pb); err != nil {
		return identity{}, fmt.Errorf("proc_pidpath %d: %w", pid, err)
	}
	exe, ok := cString(pb)
	if !ok || !filepath.IsAbs(exe) {
		return identity{}, fmt.Errorf("proc_pidpath %d: no absolute path", pid)
	}
	vb := make([]byte, vnodePathInfoSize)
	if n, err := procInfo(pid, procPIDVnodePathInfo, vb); err != nil || n != vnodePathInfoSize {
		return identity{}, fmt.Errorf("proc_pidinfo vnodepathinfo %d: %d bytes, %v", pid, n, err)
	}
	cwd, ok := cString(vb[vnodeInfoSize : vnodeInfoSize+maxPathLen])
	if !ok || !filepath.IsAbs(cwd) {
		return identity{}, fmt.Errorf("proc_pidinfo vnodepathinfo %d: no absolute working directory", pid)
	}
	b, err := unix.SysctlRaw("kern.procargs2", int(pid))
	if err != nil {
		return identity{}, fmt.Errorf("kern.procargs2 %d: %w", pid, err)
	}
	_, args, err := ParseProcargs2(b)
	if err != nil {
		return identity{}, err
	}
	if again, err := ownProcess(pid, uid); err != nil || again != start {
		return identity{}, fmt.Errorf("process %d changed while it was read", pid)
	}
	return identity{exe: exe, cwd: cwd, args: args}, nil
}

// The magic OID 0.3 translates a name.
func nameToMIB(name string) ([]int32, error) {
	var buf [unix.CTL_MAXNAME + 2]int32
	n := uintptr(unix.CTL_MAXNAME) * unsafe.Sizeof(buf[0])
	b := []byte(name)
	if err := sysctl([]int32{0, 3}, (*byte)(unsafe.Pointer(&buf[0])), &n, &b[0], uintptr(len(b))); err != nil {
		return nil, err
	}
	return buf[:n/unsafe.Sizeof(buf[0])], nil
}
