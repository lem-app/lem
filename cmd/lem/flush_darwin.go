// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build darwin

package main

import (
	"os"

	"golang.org/x/sys/unix"
)

// fread is <sys/fcntl.h>'s FREAD: TIOCFLUSH with it discards the input
// queue only. x/sys does not define it for darwin.
const fread = 0x1

// flushInput discards what was typed on the terminal but not yet read,
// so typed-ahead input cannot answer a prompt; BSD has
// TIOCFLUSH where Linux has TCFLSH.
func flushInput(f *os.File) { _ = unix.IoctlSetPointerInt(int(f.Fd()), unix.TIOCFLUSH, fread) }

// sameTerminal is unknown on darwin, as before this file existed
// (flush_other.go): stdin and stdout are not used as the console, and the
// controlling terminal is (openConsole).
func sameTerminal(_, _ *os.File) bool { return false }
