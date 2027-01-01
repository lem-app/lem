// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package peer

import (
	"errors"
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

// broken asks a kqueue, as poll says of no connection that it broke, and to read the error off the socket would take
// it from the read it is meant for. The state does not tell: closed is also one that both ends have ended well.
func broken(fd uintptr) bool {
	kq, err := unix.Kqueue()
	if err != nil {
		return false
	}
	defer unix.Close(kq)
	ev := make([]unix.Kevent_t, 1)
	unix.SetKevent(&ev[0], int(fd), unix.EVFILT_READ, unix.EV_ADD)
	for {
		n, err := unix.Kevent(kq, ev, ev, &unix.Timespec{})
		if !errors.Is(err, unix.EINTR) {
			return err == nil && n == 1 && ev[0].Flags&unix.EV_EOF != 0 && ev[0].Fflags != 0
		}
	}
}
