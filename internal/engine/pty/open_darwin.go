// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package pty

import (
	"errors"
	"fmt"
	"os"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	// How often /dev/ptmx is opened before its ENXIO is believed, and the pause in between.
	masterTries = 20
	masterPause = time.Millisecond
	// How long the grant may take, which it does in microseconds, and how many terminals are
	// tried when it does not end.
	grantTime  = 500 * time.Millisecond
	grantTries = 5
)

var errGrant = errors.New("the grant did not end")

// Counted for the tests: nothing else shows that the kernel did it.
var grantsNotEnded atomic.Int64

func openPtmx() (int, error) {
	return unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
}

func askGrant(m int) error { return unix.IoctlSetInt(m, unix.TIOCPTYGRANT, 0) }

// openMaster opens the owner's end with ptmx. macOS chooses the new terminal's number first
// and takes it later in the same open. When every slot of its table is in use, the number is
// the one after the last, and the table is made larger to hold it only if it is still full by
// then: a terminal of any program's that is closed in between makes the open fail with ENXIO,
// and leaves a slot free for the next try. The pause is for that slot's old name to go: see
// grant.
//
// A Mac that has as many terminals as it allows answers ENXIO too, and every time. It is told
// after the tries, with the error that Linux has for it.
func openMaster(ptmx func() (int, error)) (int, error) {
	for try := range masterTries {
		if try > 0 {
			time.Sleep(masterPause)
		}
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

// grant makes the program's end the user's with ask; until then it is root's. When it returns
// errGrant, m is closed.
//
// A terminal that closes, of any program's, frees its slot just before its name under /dev is
// removed. One opened in that gap takes the slot and gets no name, for as long as it is open,
// and the open does not say so. The grant then never returns: the kernel has the thread make
// the same call again, for ever, and a signal does not end it. But each time it looks the
// descriptor up again, so closing it does. Should the number be another file's by the next
// look, that file refuses the call, or is another terminal of this process: it is granted to
// the same user once more, and loses no more than a mode its program gave it (mesg n).
func grant(m int, ask func(int) error) error {
	closed := make(chan struct{})
	late := time.AfterFunc(grantTime, func() {
		_ = unix.Close(m)
		close(closed)
	})
	err := ask(m)
	if !late.Stop() {
		<-closed
		grantsNotEnded.Add(1)
		return errGrant
	}
	return os.NewSyscallError("TIOCPTYGRANT", err)
}

func open() (master, slave int, err error) { return openPair(openPtmx, askGrant) }

func openPair(ptmx func() (int, error), ask func(int) error) (master, slave int, err error) {
	for range grantTries {
		m, err := openMaster(ptmx)
		if err != nil {
			return -1, -1, err
		}
		if err := grant(m, ask); err == errGrant {
			continue
		} else if err != nil {
			_ = unix.Close(m)
			return -1, -1, err
		}
		s, err := openSlave(m)
		if err != nil {
			_ = unix.Close(m)
			return -1, -1, err
		}
		return m, s, nil
	}
	return -1, -1, os.NewSyscallError("TIOCPTYGRANT", errGrant)
}

func openSlave(m int) (int, error) {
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
