// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package peer

import (
	"errors"
	"net"

	"golang.org/x/sys/unix"
)

// Gone calls f once the other end of c is closed, which a read does not tell from an end that has only
// said its last byte. It does so too once both ends have said theirs. After stop f is not called, and
// does not run any more.
func Gone(c *net.UnixConn, f func()) (stop func(), err error) {
	// A read of c that waits keeps every other from waiting on the same descriptor.
	own, err := c.File()
	if err != nil {
		return nil, err
	}
	rc, err := own.SyscallConn()
	if err != nil {
		_ = own.Close()
		return nil, err
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		if rc.Read(hungUp) == nil {
			f()
		}
	}()
	return func() {
		_ = own.Close()
		<-done
	}, nil
}

// Closed says whether the other end of c is closed now, once a read of c has come to its end.
func Closed(c *net.UnixConn) bool {
	rc, err := c.SyscallConn()
	closed := false
	return err != nil || rc.Control(func(fd uintptr) { closed = hungUp(fd) }) != nil || closed
}

// hungUp asks for room to write: on macOS an end that has said its last byte counts as hung up for
// whoever asks for bytes to read.
func hungUp(fd uintptr) bool {
	p := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLOUT}}
	for {
		_, err := unix.Poll(p, 0)
		if !errors.Is(err, unix.EINTR) {
			return err == nil && p[0].Revents&(unix.POLLHUP|unix.POLLERR) != 0
		}
	}
}
