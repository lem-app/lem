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

type console struct {
	in          io.Reader
	out         io.Writer
	tty         *os.File
	interactive bool
	close       func()

	reading atomic.Bool
	exit    func(code int)
}

// Answers come only from the terminal that shows the question: under `curl | sh`
// or a pipe, stdin cannot answer, so it is never read.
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
		// A /dev/tty that is not a terminal (a file or pipe in its place) is no person.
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

type answerReader struct {
	r io.Reader
	c *console
}

func (a *answerReader) Read(p []byte) (int, error) {
	a.c.reading.Store(true)
	defer a.c.reading.Store(false)
	return a.r.Read(p)
}

// Discards typed-ahead input, so nothing typed before a question answers it unread.
func (c *console) flush() {
	if c.tty != nil {
		flushInput(c.tty)
	}
}

// A terminal read does not see ctx's cancellation; without this, Ctrl-C would
// wait for Enter, which answers no.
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

// Stdin stays unread even without a terminal.
type eofReader struct{}

func (eofReader) Read([]byte) (int, error) { return 0, io.EOF }

var errNoTTYInTests = errors.New("a test binary does not open /dev/tty")

func openControllingTTY() (*os.File, error) {
	if testing.Testing() {
		return nil, errNoTTYInTests
	}
	return os.OpenFile("/dev/tty", os.O_RDWR, 0)
}
