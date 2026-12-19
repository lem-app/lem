// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package pty

import (
	"os"

	"golang.org/x/sys/unix"
)

func open() (master, slave int, err error) {
	m, err := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, -1, &os.PathError{Op: "open", Path: "/dev/ptmx", Err: err}
	}
	if err := unix.IoctlSetPointerInt(m, unix.TIOCSPTLCK, 0); err != nil {
		_ = unix.Close(m)
		return -1, -1, os.NewSyscallError("TIOCSPTLCK", err)
	}
	// The kernel opens the other end of this very terminal. By its number and a path under
	// /dev/pts it could be another's: the number misread, or another devpts mounted there.
	// The argument is flags and no address; x/sys has no call that takes one and returns one.
	s, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(m), unix.TIOCGPTPEER, unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC)
	if errno != 0 {
		_ = unix.Close(m)
		return -1, -1, os.NewSyscallError("TIOCGPTPEER", errno)
	}
	return m, int(s), nil
}
