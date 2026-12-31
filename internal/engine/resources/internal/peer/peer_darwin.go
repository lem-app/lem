// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package peer

import (
	"net"
	"time"

	"golang.org/x/sys/unix"
)

func userOf(fd int) (int, error) {
	cred, err := unix.GetsockoptXucred(fd, unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
	if err != nil {
		return -1, err
	}
	return int(cred.Uid), nil
}

func processOf(fd int) (int, error) {
	return unix.GetsockoptInt(fd, unix.SOL_LOCAL, unix.LOCAL_PEERPID)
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

// broken goes by the state, as poll says of no connection that it broke. An error is said of one that is gone.
func broken(fd uintptr) bool {
	i, err := unix.GetsockoptTCPConnectionInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_CONNECTION_INFO)
	return err != nil || i.State == 0 // TCPS_CLOSED
}
