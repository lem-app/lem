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
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"sync/atomic"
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

	reading atomic.Bool    // a question is waiting for its answer
	exit    func(code int) // os.Exit; tests record it
}

// openConsole picks the terminal the person answers on:
//
//  1. stdin and stdout are the same terminal: that one.
//  2. otherwise, when openTTY is given, the process's controlling
//     terminal, /dev/tty, opened read-write, if it is a terminal: the
//     questions are written to it and the answers read from it, never
//     from stdin. Under `curl … | sh` stdin is the script itself
//     (install.sh hands lem install /dev/null), and under
//     `printf yes | lem enroll` it is whatever was piped in: neither can
//     answer a question, and nothing on stdin is ever read. Two different
//     terminals on stdin and stdout count as neither: the answer must come
//     from where the question is shown.
//  3. neither (CI, a service, `ssh host cmd` without -t, setsid): no
//     terminal; not interactive, so every question is no and enrollment
//     needs --expect-issuer and --expect-account.
//
// openTTY opens the controlling terminal (openControllingTTY for lem
// install and lem enroll; nil for lem update and lem uninstall, which keep
// the old rule; tests pass a pseudo-terminal or a failure).
func openConsole(stdin io.Reader, stdout io.Writer, openTTY func() (*os.File, error)) *console {
	in, inOK := stdin.(*os.File)
	out, outOK := stdout.(*os.File)
	if inOK && outOK && isTerminal(in) && isTerminal(out) && sameTerminal(in, out) {
		return newConsole(in, out, in, func() {})
	}
	none := &console{in: eofReader{}, out: stdout, interactive: false, close: func() {}, exit: os.Exit}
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
	return newConsole(t, t, t, func() { _ = t.Close() })
}

func newConsole(in io.Reader, out io.Writer, tty *os.File, closeFn func()) *console {
	c := &console{out: out, tty: tty, interactive: true, close: closeFn, exit: os.Exit}
	c.in = &answerReader{r: in, c: c}
	return c
}

// answerReader marks the time a question waits for its answer, so that an
// interrupt then ends the process at once (interruptOn).
type answerReader struct {
	r io.Reader
	c *console
}

func (a *answerReader) Read(p []byte) (int, error) {
	a.c.reading.Store(true)
	defer a.c.reading.Store(false)
	return a.r.Read(p)
}

// flush discards what was typed on the terminal and not yet read, so that
// nothing typed before a question (during a download, or a second "yes"
// at the consent) answers it unread. Every question calls it first.
func (c *console) flush() {
	if c.tty != nil {
		flushInput(c.tty)
	}
}

// interruptOn ends the process when ctx is cancelled (Ctrl-C, SIGTERM)
// while a question waits for its answer: a read from a terminal does not
// see the cancellation, and the person would have to press Enter (which
// answers no) to get out. The terminal's modes were never changed, so
// there is nothing to restore; the line is ended so that the shell's
// prompt starts on its own. Anything the run left half done is what an
// interrupted install resumes (ADR-0005 §6.7).
func (c *console) interruptOn(ctx context.Context) {
	if !c.interactive {
		return
	}
	go func() {
		<-ctx.Done()
		if c.reading.Load() {
			fmt.Fprintln(c.out)
			c.exit(130)
		}
	}()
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
