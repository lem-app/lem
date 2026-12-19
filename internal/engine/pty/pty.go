// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package pty opens a pseudo-terminal and starts a program on it, on Linux and macOS.
package pty

import (
	"os"
	"os/exec"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Open opens a new pseudo-terminal: the end its owner reads and writes, and the end a program
// has as its terminal. No other program inherits either, and neither becomes the caller's
// controlling terminal. Close on the owner's end ends a read or write of it in flight.
func Open() (master, slave *os.File, err error) {
	// One system call after another on plain descriptors, and files only once the pair is
	// whole: macOS refuses to make the owner's end non-blocking before the other is open.
	m, s, err := open()
	if err != nil {
		return nil, nil, err
	}
	if err := unix.SetNonblock(m, true); err != nil {
		_ = unix.Close(m)
		_ = unix.Close(s)
		return nil, nil, os.NewSyscallError("fcntl", err)
	}
	master = os.NewFile(uintptr(m), "/dev/ptmx")
	// A file takes a deadline only when the runtime waits for it. One that it cannot wait for
	// has to block, or its reads fail when there is nothing to read: a terminal whose reader
	// outlives its close is better than one that cannot be read.
	if master.SetDeadline(time.Time{}) != nil {
		_ = unix.SetNonblock(m, false)
	}
	// Blocking, as a program expects of its terminal: the mode goes with the descriptor.
	return master, os.NewFile(uintptr(s), "pty"), nil
}

// Start starts cmd on a new pseudo-terminal, which is its standard input, output and error and
// its controlling terminal, and has its size before the program runs. The end returned is the
// owner's; the caller closes it, and waits for cmd. An error of the system's is found in the
// one returned with errors.Is.
func Start(cmd *exec.Cmd, cols, rows uint16) (*os.File, error) {
	master, slave, err := Open()
	if err != nil {
		return nil, err
	}
	defer slave.Close()
	if err := unix.IoctlSetWinsize(int(slave.Fd()), unix.TIOCSWINSZ, &unix.Winsize{Col: cols, Row: rows}); err != nil {
		_ = master.Close()
		return nil, os.NewSyscallError("TIOCSWINSZ", err)
	}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true}
	if err := cmd.Start(); err != nil {
		_ = master.Close()
		return nil, err
	}
	return master, nil
}
