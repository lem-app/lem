// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// fdPath is the path of the file open as fd, every link on the way resolved.
func fdPath(fd int) (string, error) {
	buf := make([]byte, unix.PathMax)
	// The address is made a number in the system call's own arguments and nowhere before: the
	// goroutine's stack, where buf is, may move until then.
	if _, _, errno := syscall.Syscall(syscall.SYS_FCNTL, uintptr(fd), unix.F_GETPATH, uintptr(unsafe.Pointer(&buf[0]))); errno != 0 {
		return "", errno
	}
	n := 0
	for n < len(buf) && buf[n] != 0 {
		n++
	}
	return string(buf[:n]), nil
}
