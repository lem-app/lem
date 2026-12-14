// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"os"

	"golang.org/x/sys/unix"
)

// flushInput discards what was typed on the terminal but not yet read
// (tcflush TCIFLUSH), so typed-ahead input cannot answer a prompt.
func flushInput(f *os.File) { _ = unix.IoctlSetInt(int(f.Fd()), unix.TCFLSH, unix.TCIFLUSH) }

// sameTerminal reports whether a and b are the same terminal device, so
// that an answer typed on stdin answers the question shown on stdout.
func sameTerminal(a, b *os.File) bool {
	var sa, sb unix.Stat_t
	if unix.Fstat(int(a.Fd()), &sa) != nil || unix.Fstat(int(b.Fd()), &sb) != nil {
		return false
	}
	return sa.Mode&unix.S_IFMT == unix.S_IFCHR && sb.Mode&unix.S_IFMT == unix.S_IFCHR && sa.Rdev == sb.Rdev
}
