// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// proc names one process for as long as it lives: a process ID alone is given to another
// process later.
type proc struct {
	pid   int
	start uint64
}

// A process that has exited and is not yet waited for.
const procZombie = 5

func procOf(k *unix.KinfoProc) proc {
	st := k.Proc.P_starttime
	return proc{pid: int(k.Proc.P_pid), start: uint64(st.Sec)*1_000_000 + uint64(st.Usec)}
}

// sessionProcs lists the user's processes of session sid that still run; false when the
// kernel's process table cannot be read. The table does not name a process's session, so each
// of the user's processes is asked for its own.
func sessionProcs(sid int) ([]proc, bool) {
	all, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, false
	}
	uid := uint32(os.Geteuid())
	var out []proc
	for i := range all {
		k := &all[i]
		pid := int(k.Proc.P_pid)
		if pid <= 1 || k.Eproc.Ucred.Uid != uid || k.Proc.P_stat == procZombie {
			continue
		}
		if s, err := unix.Getsid(pid); err != nil || s != sid {
			continue
		}
		out = append(out, procOf(k))
	}
	return out, true
}

// signalProc sends sigs to p if it is still the process that was listed: the same start time,
// in session sid. The look and the signal are as close as two calls; the kernel offers no
// handle on a process that is not a child.
func signalProc(p proc, sid int, sigs ...syscall.Signal) bool {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", p.pid)
	if err != nil || k.Proc.P_stat == procZombie || procOf(k) != p {
		return false
	}
	if s, err := unix.Getsid(p.pid); err != nil || s != sid {
		return false
	}
	for _, sig := range sigs {
		_ = syscall.Kill(p.pid, sig)
	}
	return true
}

// The kind of ID that is a process ID, to waitid.
const idPID = 1

// awaitExit returns when the child pid has exited, and leaves it to be collected: until it
// is, its number is given to no other process.
func awaitExit(pid int) error {
	// Larger than the kernel's record of how the child ended, which is not read.
	var info [16]uint64
	for {
		_, _, errno := syscall.Syscall6(syscall.SYS_WAITID, idPID, uintptr(pid), uintptr(unsafe.Pointer(&info[0])),
			syscall.WEXITED|syscall.WNOWAIT, 0, 0)
		if errno == 0 {
			return nil
		}
		if errno != syscall.EINTR {
			return errno
		}
	}
}

// proc_info(2), the call under libproc (bsd/sys/proc_info.h): PROC_PIDVNODEPATHINFO answers two
// vnode_info_path, the working directory's first, each a vnode_info of 152 bytes and a path of
// MAXPATHLEN.
const (
	procInfoCallPIDInfo  = 2
	procPIDVnodePathInfo = 9
	vnodeInfoSize        = 152
	maxPathLen           = 1024
)

// workingDir is the folder process pid works in, if it is the same process in session sid
// both before and after the folder is read. A folder that was removed is none.
func workingDir(pid, sid int) (string, bool) {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || k.Proc.P_stat == procZombie {
		return "", false
	}
	before := procOf(k)
	if s, err := unix.Getsid(pid); err != nil || s != sid {
		return "", false
	}
	buf := make([]byte, 2*(vnodeInfoSize+maxPathLen))
	n, _, errno := syscall.Syscall6(unix.SYS_PROC_INFO, procInfoCallPIDInfo, uintptr(pid), procPIDVnodePathInfo, 0,
		uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if errno != 0 || int(n) != len(buf) {
		return "", false
	}
	path := buf[vnodeInfoSize : vnodeInfoSize+maxPathLen]
	end := bytes.IndexByte(path, 0)
	if end <= 0 {
		return "", false
	}
	dir := string(path[:end])
	if !filepath.IsAbs(dir) {
		return "", false
	}
	if k, err := unix.SysctlKinfoProc("kern.proc.pid", pid); err != nil || procOf(k) != before {
		return "", false
	}
	if s, err := unix.Getsid(pid); err != nil || s != sid {
		return "", false
	}
	if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
		return "", false
	}
	return dir, true
}
