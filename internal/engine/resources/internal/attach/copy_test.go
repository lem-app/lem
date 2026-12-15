// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package attach

import (
	"bytes"
	"testing"
	"time"
)

func readAll(m *memStream) []byte {
	m.mu.Lock()
	defer m.mu.Unlock()
	b := append([]byte(nil), m.buf...)
	m.buf = m.buf[:0]
	return b
}

const set = "\x1b]52;c;QUFB\x07"

// Even when tmux's write is split across reads.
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

func TestCopyNotKept(t *testing.T) {
	m := newMemStream()
	_ = m.WriteDAT([]byte("\x01\x1b[")) // mid-sequence
	m.copy([]byte(set), time.Now().Add(-2*CopyHold))
	_ = m.WriteDAT([]byte("\x01m"))
	if got := readAll(m); bytes.Contains(got, []byte("]52;")) {
		t.Fatalf("a copy held past CopyHold went in: %q", got)
	}
	_ = m.WriteDAT([]byte("\x01\x1b["))
	m.copy([]byte(set), time.Now())
	m.close()
	if m.copy([]byte(set), time.Now()) {
		t.Fatal("a closed attachment took a copy")
	}
	m.mu.Lock()
	held := m.held
	m.mu.Unlock()
	if held != nil {
		t.Fatal("closing kept a held copy")
	}
}

func TestCopyDroppedWhenBehind(t *testing.T) {
	m := newMemStream()
	_ = m.WriteDAT(append([]byte{tagStdout}, bytes.Repeat([]byte("x"), CopyMaxBuffered)...))
	if m.copy([]byte(set), time.Now()) {
		t.Fatal("a copy went into a full buffer")
	}
}
