// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

//go:build darwin

package main

import (
	"os"

	"golang.org/x/sys/unix"
)

// fread is <sys/fcntl.h>'s FREAD: TIOCFLUSH with it discards the input
// queue only. x/sys does not define it for darwin.
const fread = 0x1

// flushInput discards what was typed on the terminal but not yet read
// (ADR-0008 §4.1), so typed-ahead input cannot answer a prompt; BSD has
// TIOCFLUSH where Linux has TCFLSH.
func flushInput(f *os.File) { _ = unix.IoctlSetPointerInt(int(f.Fd()), unix.TIOCFLUSH, fread) }

// sameTerminal is unknown on darwin, as before this file existed
// (flush_other.go): stdin and stdout are not used as the console, and the
// controlling terminal is (openConsole). Giving darwin Linux's fstat test
// is the installer's half of ADR-0008 phase 1.
func sameTerminal(_, _ *os.File) bool { return false }
