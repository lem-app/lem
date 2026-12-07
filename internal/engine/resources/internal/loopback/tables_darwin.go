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
	"net/netip"
	"path/filepath"
	"slices"
	"strconv"
	"syscall"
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

// proc_info(2), the system call under libproc's proc_pidinfo and
// proc_pidpath (XNU bsd/sys/proc_info.h): flavors and sizes of the two
// reads pidProgram makes.
const (
	procInfoCallPIDInfo  = 2    // PROC_INFO_CALL_PIDINFO
	procPIDVnodePathInfo = 9    // PROC_PIDVNODEPATHINFO
	procPIDPathInfo      = 11   // PROC_PIDPATHINFO
	pathInfoSize         = 4096 // PROC_PIDPATHINFO_MAXSIZE
	// struct proc_vnodepathinfo is two struct vnode_info_path (the working
	// directory, then the root), each a struct vnode_info (152 bytes) and
	// a MAXPATHLEN (1024) path.
	vnodePathInfoSize = 2 * (vnodeInfoSize + maxPathLen)
	vnodeInfoSize     = 152
	maxPathLen        = 1024
)

// The descriptor reads of socketHolders (bsd/sys/proc_info.h).
const (
	procInfoCallPIDFDInfo = 3 // PROC_INFO_CALL_PIDFDINFO
	procPIDListFDs        = 1 // PROC_PIDLISTFDS
	procPIDFDSocketInfo   = 3 // PROC_PIDFDSOCKETINFO
	fdInfoSize            = 8 // struct proc_fdinfo: int32 proc_fd, uint32 proc_fdtype
	fdTypeSocket          = 2 // PROX_FDTYPE_SOCKET
	// struct socket_fdinfo: a struct proc_fileinfo (24 bytes), then a
	// struct socket_info: soi_stat (136), soi_so at 160, soi_pcb, soi_type,
	// soi_protocol at 180, soi_family at 184, ..., soi_kind at 256, and
	// soi_proto at 264: for SOCKINFO_TCP a struct tcp_sockinfo, whose
	// struct in_sockinfo has insi_lport at +4, insi_vflag at +24,
	// insi_laddr at +48 (16 bytes; IPv4 the last 4) and is followed by
	// tcpsi_state at +80. The kernel writes the whole struct (816 bytes on
	// current releases) and refuses a buffer that is too small.
	socketFDInfoBuf = 2048
	offSoiSo        = 160
	offSoiProtocol  = 180
	offSoiFamily    = 184
	offSoiKind      = 256
	offInsiLport    = 264 + 4
	offInsiLaddr    = 264 + 48
	offTcpsiState   = 264 + 80
	socketFDInfoMin = offTcpsiState + 4
	sockinfoTCP     = 2 // SOCKINFO_TCP
	tsiListen       = 1 // TSI_S_LISTEN
	afInet          = 2
	afInet6         = 30
)

// procInfoCall is proc_info(call, pid, flavor, arg, buf): the bytes the
// kernel wrote, or with no buf the size it would.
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

// procInfo is proc_info(PROC_INFO_CALL_PIDINFO, pid, flavor, 0, buf).
func procInfo(pid int32, flavor int, buf []byte) (int, error) {
	return procInfoCall(procInfoCallPIDInfo, pid, flavor, 0, buf)
}

// socketHolders is, for each listening socket of rows, the lowest-PID
// process of uid that holds it (program.go), each PID once. The engine
// user's processes are read in ascending PID order with discovery's bounds
// (maxProcs, maxFDs); a socket is a row's when it is a LISTEN TCP socket
// of the row's family, address and port, and the sockets found (told
// apart by soi_so) must be exactly as many as rows, each held: anything
// else, or a read that fails, is an error (fail closed).
func socketHolders(uid uint32, rows []Socket) ([]int32, error) {
	type key struct {
		v6   bool
		addr netip.Addr
		port uint16
	}
	want := map[key]int{}
	for _, s := range rows {
		want[key{!s.Addr.Is4(), s.Addr, s.Port}]++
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
	holder := map[uint64]int32{} // soi_so -> its first holder
	per := map[key]int{}         // sockets found per row key
	var holders []int32
	budget := maxFDs
	fb := make([]byte, socketFDInfoBuf)
	for _, pid := range pids {
		n, err := procInfo(pid, procPIDListFDs, nil)
		if err != nil || n <= 0 {
			continue // gone, or no descriptors to read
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
		for i := 0; i+fdInfoSize <= n; i += fdInfoSize {
			budget--
			if budget < 0 {
				return nil, errors.New("past the scan's bounds")
			}
			fd := int32(binary.NativeEndian.Uint32(lb[i:]))
			if binary.NativeEndian.Uint32(lb[i+4:]) != fdTypeSocket {
				continue
			}
			clear(fb)
			m, err := procInfoCall(procInfoCallPIDFDInfo, pid, procPIDFDSocketInfo, uint64(fd), fb)
			if err != nil || m < socketFDInfoMin {
				continue // closed meanwhile
			}
			ne := binary.NativeEndian
			if ne.Uint32(fb[offSoiKind:]) != sockinfoTCP || ne.Uint32(fb[offSoiProtocol:]) != ipprotoTCP ||
				ne.Uint32(fb[offTcpsiState:]) != tsiListen {
				continue
			}
			var k key
			switch ne.Uint32(fb[offSoiFamily:]) {
			case afInet:
				k.addr = netip.AddrFrom4([4]byte(fb[offInsiLaddr+12 : offInsiLaddr+16]))
			case afInet6:
				k.v6, k.addr = true, netip.AddrFrom16([16]byte(fb[offInsiLaddr:offInsiLaddr+16]))
			default:
				continue
			}
			lp := uint16(ne.Uint32(fb[offInsiLport:]))
			k.port = lp>>8 | lp<<8 // network order in the int's low half
			if want[k] == 0 {
				continue
			}
			so := ne.Uint64(fb[offSoiSo:])
			if _, ok := holder[so]; ok {
				continue
			}
			holder[so] = pid
			per[k]++
			hit = true
		}
		if hit {
			holders = append(holders, pid)
		}
	}
	for k, n := range want {
		if per[k] != n {
			return nil, fmt.Errorf("%d of %d listening sockets on %v:%d held by the engine's user", per[k], n, k.addr, k.port)
		}
	}
	if len(per) != len(want) {
		return nil, errors.New("listening sockets beyond the table's")
	}
	return holders, nil
}

// cString is b up to its first NUL, which it must have.
func cString(b []byte) (string, bool) {
	i := bytes.IndexByte(b, 0)
	if i <= 0 {
		return "", false
	}
	return string(b[:i]), true
}

// ownProcess is the start time of process pid, when its real and
// effective UID are both uid, the engine's.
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

// pidStart is the start time of process pid (SocketKey).
func pidStart(pid int32) (string, bool) {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", int(pid))
	if err != nil || k == nil || k.Proc.P_pid != pid {
		return "", false
	}
	return startOf(k), true
}

// pidProgram is the program of process pid on darwin (program.go): its
// executable's absolute path (PROC_PIDPATHINFO, the vnode's path, as
// proc_pidpath), its working directory (PROC_PIDVNODEPATHINFO) and its
// arguments (the kern.procargs2 sysctl), which an unprivileged process may
// read for its own user's processes; only when the process's real and
// effective UID are both uid, the engine's, and its start time is the same
// after the reads (not a PID reused meanwhile). Any failure, or a path
// that is not absolute, is an error, and the guests of the app fail
// closed.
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
