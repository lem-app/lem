// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build darwin

package main

import (
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/pty"
)

// _IOR('f', 127, int) from <sys/filio.h>; x/sys does not define it for darwin.
const fionread = 0x4004667f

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
