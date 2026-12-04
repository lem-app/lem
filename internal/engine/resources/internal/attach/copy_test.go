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

package attach

import (
	"bytes"
	"testing"
	"time"
)

func TestVTGround(t *testing.T) {
	for _, c := range []struct {
		in     string
		ground bool
	}{
		{"", true},
		{"plain text\r\n", true},
		{"\x1b", false},
		{"\x1b[", false},
		{"\x1b[31", false},
		{"\x1b[31m", true},
		{"\x1b[?1049h", true},
		{"\x1b(", false},
		{"\x1b(B", true},
		{"\x1b7", true},
		{"\x1b]0;title", false},
		{"\x1b]0;title\x07", true},
		{"\x1b]8;;https://x\x1b", false},
		{"\x1b]8;;https://x\x1b\\", true},
		{"\x1bPq\x07", false},                   // DCS: BEL is not its end
		{"\x1bPtmux;\x1b\x1b]52;c;?\x07", true}, // ... but ESC leaves it, as in xterm.js
		{"\x1bPq#0;1\x1b\\", true},
		{"\x1b_apc\x07", false},
		{"\x1b_apc\x1b\\", true},
		{"\x1b]0;t\x18", true}, // CAN
		{"\xc3", false},        // half of é
		{"\xc3\xa9", true},
		{"\xe2\x9c", false},
		{"\xe2\x9c\x93", true},
		{"\xc2\x9b", false},           // U+009B: CSI
		{"\xc2\x9b31m", true},         //
		{"\xc2\x9d0;t", false},        // U+009D: OSC
		{"\xc2\x9d0;t\xc2\x9c", true}, // ... ended by U+009C
		{"\x1b[31\x1b[0m", true},
	} {
		var v vt
		v.feed([]byte(c.in))
		if v.ground() != c.ground {
			t.Errorf("%q: ground %v, want %v", c.in, v.ground(), c.ground)
		}
	}
}

func readAll(m *memStream) []byte {
	m.mu.Lock()
	defer m.mu.Unlock()
	b := append([]byte(nil), m.buf...)
	m.buf = m.buf[:0]
	return b
}

const set = "\x1b]52;c;QUFB\x07"

// A copy goes in at once at a ground point, and waits for one otherwise:
// it never lands inside an escape sequence or a UTF-8 character tmux
// wrote, even when tmux's write is split across reads.
func TestCopyAtGround(t *testing.T) {
	m := newMemStream()
	now := time.Now()
	_ = m.WriteDAT([]byte("\x01hello"))
	if !m.copy([]byte(set), now) {
		t.Fatal("refused")
	}
	if got := string(readAll(m)); got != "hello"+set {
		t.Fatalf("got %q", got)
	}
	_ = m.WriteDAT([]byte("\x01a\x1b[3"))
	m.copy([]byte(set), now)
	_ = m.WriteDAT([]byte("\x011m\xe2\x9c"))
	_ = m.WriteDAT([]byte("\x01\x93b"))
	if got := string(readAll(m)); got != "a\x1b[31m\xe2\x9c\x93b"+set {
		t.Fatalf("got %q", got)
	}
	// The later of two held copies wins.
	_ = m.WriteDAT([]byte("\x01\x1b]0;x"))
	m.copy([]byte("\x1b]52;c;Rk9P\x07"), now)
	m.copy([]byte(set), now)
	_ = m.WriteDAT([]byte("\x01\x07"))
	if got := string(readAll(m)); got != "\x1b]0;x\x07"+set {
		t.Fatalf("got %q", got)
	}
}

// SECURE: nothing is kept for later: a copy held longer than CopyHold is
// dropped, a closed attachment takes none, and closing drops a held one.
func TestCopyNotKept(t *testing.T) {
	m := newMemStream()
	_ = m.WriteDAT([]byte("\x01\x1b[")) // mid-sequence
	m.copy([]byte(set), time.Now().Add(-2*CopyHold))
	_ = m.WriteDAT([]byte("\x01m"))
	if got := readAll(m); bytes.Contains(got, []byte("]52;")) {
		t.Fatalf("SECURE: a copy held past CopyHold went in: %q", got)
	}
	_ = m.WriteDAT([]byte("\x01\x1b["))
	m.copy([]byte(set), time.Now())
	m.close()
	if m.copy([]byte(set), time.Now()) {
		t.Fatal("SECURE: a closed attachment took a copy")
	}
	m.mu.Lock()
	held := m.held
	m.mu.Unlock()
	if held != nil {
		t.Fatal("SECURE: closing kept a held copy")
	}
}

// A reader that is behind gets no copy (it would only add to what waits).
func TestCopyDroppedWhenBehind(t *testing.T) {
	m := newMemStream()
	_ = m.WriteDAT(append([]byte{tagStdout}, bytes.Repeat([]byte("x"), CopyMaxBuffered)...))
	if m.copy([]byte(set), time.Now()) {
		t.Fatal("a copy went into a full buffer")
	}
}
