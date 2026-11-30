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
	"testing"
	"time"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
)

// fionread is <sys/filio.h>'s FIONREAD, _IOR('f', 127, int), which x/sys
// does not define for darwin.
const fionread = 0x4004667f

// Typed-ahead input on a terminal is gone after flushInput.
func TestDarwinFlushInputDiscardsTypeAhead(t *testing.T) {
	ptm, tty, err := pty.Open()
	if err != nil {
		t.Fatal(err)
	}
	defer ptm.Close()
	defer tty.Close()
	if _, err := ptm.Write([]byte("yes\n")); err != nil {
		t.Fatal(err)
	}
	pending := func() int {
		n, err := unix.IoctlGetInt(int(tty.Fd()), fionread)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	for deadline := time.Now().Add(5 * time.Second); pending() == 0; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the typed-ahead line never reached the terminal")
		}
	}
	before := pending()
	flushInput(tty)
	if n := pending(); n != 0 {
		t.Fatalf("%d bytes still pending after flushInput (%d before)", n, before)
	}
	t.Logf("flushInput (TIOCFLUSH, FREAD): %d typed-ahead bytes discarded", before)
}
