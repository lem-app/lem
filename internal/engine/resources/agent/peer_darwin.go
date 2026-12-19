// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"net"
	"time"

	"golang.org/x/sys/unix"
)

// peer is the effective user and the process the kernel recorded for the other end when it
// connected.
func peer(c *net.UnixConn) (uid, pid int, err error) {
	rc, err := c.SyscallConn()
	if err != nil {
		return -1, 0, err
	}
	var cred *unix.Xucred
	var gerr error
	if err := rc.Control(func(fd uintptr) {
		if cred, gerr = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED); gerr == nil {
			pid, gerr = unix.GetsockoptInt(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERPID)
		}
	}); err != nil {
		return -1, 0, err
	}
	if gerr != nil {
		return -1, 0, gerr
	}
	return int(cred.Uid), pid, nil
}

// hold has nothing to keep the process that connected by.
func hold(*net.UnixConn) (alive func() bool, release func(), err error) {
	return nil, func() {}, nil
}

// now is the time as status tells when a process began.
func now() uint64 { return uint64(time.Now().UnixMicro()) }

// status is the process that started pid, and when pid itself began: a number alone is given to
// another process later.
func status(pid int) (parent int, start uint64, ok bool) {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		return 0, 0, false
	}
	st := k.Proc.P_starttime
	return int(k.Eproc.Ppid), uint64(st.Sec)*1_000_000 + uint64(st.Usec), true
}
