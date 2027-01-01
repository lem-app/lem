// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package peer

import (
	"bytes"
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"

	"golang.org/x/sys/unix"
)

func userOf(fd int) (int, error) {
	cred, err := unix.GetsockoptUcred(fd, unix.SOL_SOCKET, unix.SO_PEERCRED)
	if err != nil {
		return -1, err
	}
	return int(cred.Uid), nil
}

func processOf(fd int) (int, error) {
	cred, err := unix.GetsockoptUcred(fd, unix.SOL_SOCKET, unix.SO_PEERCRED)
	if err != nil {
		return 0, err
	}
	return int(cred.Pid), nil
}

// hold keeps the process that connected in hand: alive says whether it still runs, and while it
// does its number is no other's. A nil alive is a kernel that cannot say.
func hold(c *net.UnixConn) (alive func() bool, release func(), err error) {
	rc, err := c.SyscallConn()
	if err != nil {
		return nil, nil, err
	}
	pidfd := -1
	var gerr error
	if err := rc.Control(func(fd uintptr) {
		pidfd, gerr = unix.GetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_PEERPIDFD)
	}); err != nil {
		return nil, nil, err
	}
	if errors.Is(gerr, unix.ENOPROTOOPT) {
		return nil, func() {}, nil
	}
	if gerr != nil {
		return nil, nil, gerr
	}
	return func() bool {
		// Readable once the process has ended.
		p := []unix.PollFd{{Fd: int32(pidfd), Events: unix.POLLIN}}
		for {
			n, err := unix.Poll(p, 0)
			if !errors.Is(err, unix.EINTR) {
				return err == nil && n == 0
			}
		}
	}, func() { _ = unix.Close(pidfd) }, nil
}

// now is the time as status tells when a process began: in hundredths of a second since boot.
func now() uint64 {
	var ts unix.Timespec
	if unix.ClockGettime(unix.CLOCK_BOOTTIME, &ts) != nil {
		return 0 // before any process
	}
	return uint64(ts.Sec)*100 + uint64(ts.Nsec)/10_000_000
}

// status is the process that started pid, and when pid itself began: a number alone is given to
// another process later.
func status(pid int) (parent int, start uint64, ok bool) {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0, 0, false
	}
	// The second field is the program's name between brackets, and may hold anything.
	f := bytes.Fields(b[bytes.LastIndexByte(b, ')')+1:])
	if len(f) < 20 {
		return 0, 0, false
	}
	parent, err1 := strconv.Atoi(string(f[1]))
	start, err2 := strconv.ParseUint(string(f[19]), 10, 64)
	return parent, start, err1 == nil && err2 == nil
}

// broken is not said of a connection that both ends have ended well, as its state would.
func broken(fd uintptr) bool {
	p := []unix.PollFd{{Fd: int32(fd)}}
	for {
		_, err := unix.Poll(p, 0)
		if !errors.Is(err, unix.EINTR) {
			return err == nil && p[0].Revents&unix.POLLERR != 0
		}
	}
}
