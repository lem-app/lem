// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package pty

import (
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/unix"
)

// How often /dev/ptmx is opened before its ENXIO is believed.
const masterTries = 20

func openPtmx() (int, error) {
	return unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
}

// openMaster opens the owner's end with ptmx, openPtmx but in a test. macOS chooses the new
// terminal's number first and takes it later in the same open. When every slot of its table
// is in use, the number is the one after the last, and the table is made larger to hold it
// only if it is still full by then: a terminal of any program's that is closed in between
// makes the open fail with ENXIO, and leaves a slot free for the next try. So a try has
// nothing to wait for, and one fails again only if another close falls into it.
//
// A Mac that has as many terminals as it allows answers ENXIO too, and every time. It is told
// within the tries, with the error that Linux has for it.
func openMaster(ptmx func() (int, error)) (int, error) {
	for range masterTries {
		m, err := ptmx()
		if err == nil {
			return m, nil
		}
		if err != unix.ENXIO {
			return -1, &os.PathError{Op: "open", Path: "/dev/ptmx", Err: err}
		}
	}
	return -1, &os.PathError{Op: "open", Path: "/dev/ptmx", Err: fmt.Errorf("%w (%w)", unix.ENOSPC, unix.ENXIO)}
}

func open() (master, slave int, err error) {
	m, err := openMaster(openPtmx)
	if err != nil {
		return -1, -1, err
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
