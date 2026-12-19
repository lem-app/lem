// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package pty

import (
	"os"
	"unsafe"

	"golang.org/x/sys/unix"
)

func open() (master, slave int, err error) {
	m, err := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, -1, &os.PathError{Op: "open", Path: "/dev/ptmx", Err: err}
	}
	s, err := openSlave(m)
	if err != nil {
		_ = unix.Close(m)
		return -1, -1, err
	}
	return m, s, nil
}

func openSlave(m int) (int, error) {
	if err := unix.IoctlSetInt(m, unix.TIOCPTYGRANT, 0); err != nil {
		return -1, os.NewSyscallError("TIOCPTYGRANT", err)
	}
	if err := unix.IoctlSetInt(m, unix.TIOCPTYUNLK, 0); err != nil {
		return -1, os.NewSyscallError("TIOCPTYUNLK", err)
	}
	// The kernel writes 128 bytes, the size in the request's number. x/sys has no call for
	// it. The address is made a number in the system call's own arguments and nowhere before:
	// the goroutine's stack may move until then, and the name be written to where it was.
	var name [128]byte
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(m), unix.TIOCPTYGNAME, uintptr(unsafe.Pointer(&name[0]))); errno != 0 {
		return -1, os.NewSyscallError("TIOCPTYGNAME", errno)
	}
	path := unix.ByteSliceToString(name[:])
	s, err := unix.Open(path, unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return s, nil
}
