// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package peer

import (
	"errors"
	"net"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

// Gone calls f once the other end of c is closed, which a read does not tell from an end that has only
// said its last byte. It does so too once both ends have said theirs. After stop f is not called, and
// does not run any more.
func Gone(c *net.UnixConn, f func()) (stop func(), err error) {
	return watch(c, hungUp, f)
}

// Broken calls f once the TCP connection c is no more, though nothing reads it or its other end had said its last
// byte: a program that has gone is told of by its kernel alone, which resets what is sent to it.
func Broken(c *net.TCPConn, f func()) (stop func(), err error) { return watch(c, broken, f) }

func watch(c interface{ File() (*os.File, error) }, over func(fd uintptr) bool, f func()) (stop func(), err error) {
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
		if rc.Read(over) == nil {
			f()
		}
	}()
	return func() {
		_ = own.Close()
		<-done
	}, nil
}

// Closed says whether the other end of c is closed now, once a read of c has come to its end. Over TCP that is a
// connection that broke, as long as this end has not said its last byte: a write that fails first is told so,
// and leaves the read an end like any other.
func Closed(c syscall.Conn) bool {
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
