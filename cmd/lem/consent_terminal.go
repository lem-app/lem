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

package main

import (
	"errors"
	"io"
	"os"
	"testing"
)

// console is where lem enroll and lem install ask their questions: the
// enrollment consent (the approver's identity, then "type yes"), and the
// installer's yes/no questions (ADR-0005 §6.2, as amended).
type console struct {
	in          io.Reader // answers are read here, and only here
	out         io.Writer // the questions, and what they are about, are written here
	tty         *os.File  // the terminal the answers come from (for tcflush), nil when none
	interactive bool      // false: no person at a terminal; every question is no
	close       func()
}

// openConsole picks the terminal the person answers on:
//
//  1. stdin and stdout are both terminals: those.
//  2. otherwise the process's controlling terminal, /dev/tty, opened
//     read-write, if it is a terminal: the questions are written to it and
//     the answers read from it, never from stdin. Under `curl … | sh`
//     stdin is the script itself (install.sh hands lem install /dev/null),
//     and under `printf yes | lem enroll` it is whatever was piped in:
//     neither can answer a question, and nothing on stdin is ever read.
//  3. neither (CI, a service, `ssh host cmd` without -t, setsid): no
//     terminal; not interactive, so every question is no and enrollment
//     needs --expect-issuer and --expect-account.
//
// openTTY opens the controlling terminal (openControllingTTY in the
// binary; tests pass a pseudo-terminal or a failure).
func openConsole(stdin io.Reader, stdout io.Writer, openTTY func() (*os.File, error)) *console {
	if isTerminal(stdin) && isTerminal(stdout) {
		f, _ := stdin.(*os.File)
		return &console{in: stdin, out: stdout, tty: f, interactive: true, close: func() {}}
	}
	none := &console{in: eofReader{}, out: stdout, interactive: false, close: func() {}}
	if openTTY == nil {
		return none
	}
	t, err := openTTY()
	if err != nil {
		return none
	}
	if !isTerminal(t) {
		// /dev/tty that is not a terminal (a file or pipe put in its
		// place) is no person at a keyboard.
		_ = t.Close()
		return none
	}
	return &console{in: t, out: t, tty: t, interactive: true, close: func() { _ = t.Close() }}
}

// eofReader is the answer source without a terminal: nothing, ever. It
// keeps stdin unread even then.
type eofReader struct{}

func (eofReader) Read([]byte) (int, error) { return 0, io.EOF }

// errNoTTYInTests: a test binary never opens the developer's terminal.
var errNoTTYInTests = errors.New("a test binary does not open /dev/tty")

// openControllingTTY opens /dev/tty, the controlling terminal of this
// process's session. It fails without one (ENXIO: no controlling
// terminal) or when it cannot be opened for reading and writing.
func openControllingTTY() (*os.File, error) {
	if testing.Testing() {
		return nil, errNoTTYInTests
	}
	return os.OpenFile("/dev/tty", os.O_RDWR, 0)
}
