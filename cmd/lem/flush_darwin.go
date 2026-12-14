// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build darwin

package main

import (
	"os"

	"golang.org/x/sys/unix"
)

// FREAD makes TIOCFLUSH discard only the input queue; x/sys lacks it on darwin.
const fread = 0x1

// Typed-ahead input must not answer a prompt. BSD has TIOCFLUSH where Linux has TCFLSH.
func flushInput(f *os.File) { _ = unix.IoctlSetPointerInt(int(f.Fd()), unix.TIOCFLUSH, fread) }

func sameTerminal(_, _ *os.File) bool { return false }
