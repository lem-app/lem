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
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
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
		{"\x1b\x7f", false},            // ESC DEL: DEL is ignored in an escape
		{"\x1b\x7fM", true},            //
		{"\x1b[3\xc2\x9c", true},       // C1 ST ends a CSI too (anywhere)
		{"\x1b[\xc2\x85", true},        // C1 NEL: executed, to ground
		{"\x1b]0;t\xc2\x9b", false},    // C1 CSI inside an OSC starts a CSI
		{"\x1b]0;t\xc2\x9b0m", true},   //
		{"\x1bPq\xc2\x9d", false},      // C1 OSC inside a DCS
		{"\x1b[\xe2\x9c\x93", true},    // a non-ASCII character ends a CSI (error)
		{"\x1b]0;\xe2\x9c\x93", false}, // ... and is data in an OSC
		{"\x9b", true},                 // a raw C1 byte is no code point
		{"\xc0\x9b", true},             // overlong ESC: dropped
		{"\xe0\x80\x9b", true},         // overlong, 3 bytes: dropped
		{"\xef\xbb\xbf\x1b", false},    // U+FEFF dropped, ESC taken
		{"\xc3\x1b", false},            // broken: ESC read afresh
		{"\xe2\x9c\x1b[0m", true},      //
		{"\x1b]0;t\x1b", false},        // OSC ended by ESC goes on to ESCAPE
		{"\x1bPq\x1b", false},          // so does a DCS
	} {
		var v vt
		v.feed([]byte(c.in))
		if v.ground() != c.ground {
			t.Errorf("%q: ground %v, want %v", c.in, v.ground(), c.ground)
		}
	}
}

// SECURE: vt's table is xterm.js's: VT500_TRANSITION_TABLE is read from the
// vendored xterm.js the frame runs and replayed here, state by state, so a
// copy goes in only where the frame's own parser is in its ground state.
func TestVTMatchesXterm(t *testing.T) {
	src, err := os.ReadFile("../../../../control/web/vendor/xterm-6.0.0/lib/xterm.js")
	if err != nil {
		t.Fatal(err)
	}
	const start, end = "t.VT500_TRANSITION_TABLE=function(){", ",e}()"
	i := bytes.Index(src, []byte(start))
	if i < 0 {
		t.Fatal("no VT500_TRANSITION_TABLE in the vendored xterm.js")
	}
	body := string(src[i+len(start):])
	j := strings.Index(body, end)
	if j < 0 {
		t.Fatal("no end to VT500_TRANSITION_TABLE in the vendored xterm.js")
	}
	body = body[:j+len(end)]
	if !strings.Contains(body, "s=i(32,127),r=i(0,24);r.push(25),r.push.apply(r,i(28,32));const n=i(0,14)") {
		t.Fatalf("the table's sets changed: %.300s", body)
	}
	// NON_ASCII_PRINTABLE (0xa0, for every code past 0x9f) is a constant
	// whose minified name changes between builds (h in 5.5.0, l in 6.0.0):
	// read it from its GROUND transition, the table's first use of it.
	nm := regexp.MustCompile(`e\.add\(([a-z]),0,2,0\)`).FindStringSubmatch(body)
	if nm == nil || nm[1] == "s" || nm[1] == "r" || nm[1] == "i" || nm[1] == "o" || nm[1] == "e" {
		t.Fatalf("no NON_ASCII_PRINTABLE transition in the table: %.300s", body)
	}
	nonASCII := nm[1]
	set := func(a string) []int {
		var out []int
		span := func(lo, hi int) {
			for c := lo; c < hi; c++ {
				out = append(out, c)
			}
		}
		switch {
		case a == "s":
			span(32, 127)
		case a == "r":
			span(0, 24)
			out = append(out, 25)
			span(28, 32)
		case a == nonASCII:
			out = []int{vtNonASCII}
		case strings.HasPrefix(a, "i("):
			var lo, hi int
			if _, err := fmt.Sscanf(a, "i(%d,%d)", &lo, &hi); err != nil {
				t.Fatalf("%q: %v", a, err)
			}
			span(lo, hi)
		case strings.HasPrefix(a, "["):
			for _, f := range strings.Split(strings.Trim(a, "[]"), ",") {
				n, err := strconv.Atoi(f)
				if err != nil {
					t.Fatalf("%q: %v", a, err)
				}
				out = append(out, n)
			}
		default:
			n, err := strconv.Atoi(a)
			if err != nil {
				t.Fatalf("%q: %v", a, err)
			}
			out = []int{n}
		}
		return out
	}
	var want [vtStates][vtNonASCII + 1]uint8 // setDefault(ERROR, GROUND)
	calls := regexp.MustCompile(`e\.(add|addMany)\((s|r|`+nonASCII+`|i\(\d+,\d+\)|\[[\d,]+\]|\d+),(o|\d+),(\d+),(\d+)\)`).FindAllStringSubmatch(body, -1)
	if len(calls) < 80 {
		t.Fatalf("read %d calls only", len(calls))
	}
	for _, c := range calls {
		states := []int{}
		if c[3] == "o" {
			for s := range vtStates {
				states = append(states, int(s))
			}
		} else {
			n, _ := strconv.Atoi(c[3])
			states = append(states, n)
		}
		action, _ := strconv.Atoi(c[4])
		next, _ := strconv.Atoi(c[5])
		for _, s := range states {
			for _, code := range set(c[2]) {
				if code > vtNonASCII {
					continue
				}
				n := next
				// OSC_END (6) and DCS_UNHOOK (14) on ESC: |= ESCAPE (parse()).
				if code == 0x1b && (action == 6 || action == 14) {
					n |= int(vtEscape)
				}
				want[s][code] = uint8(n)
			}
		}
	}
	for s := range vtStates {
		for c := 0; c <= vtNonASCII; c++ {
			if vtNext[s][c] != want[s][c] {
				t.Errorf("SECURE: state %d code %#x: vt goes to %d, xterm.js to %d", s, c, vtNext[s][c], want[s][c])
			}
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

// tuiBytes is a redraw as a TUI writes one: cursor addressing, 256-colour
// SGR every 8 cells, text.
func tuiBytes(n int) []byte {
	var b bytes.Buffer
	for row := 0; b.Len() < n; row++ {
		fmt.Fprintf(&b, "\x1b[%d;1H", 1+row%40)
		for c := 0; c < 120; c += 8 {
			fmt.Fprintf(&b, "\x1b[38;5;%dm%s", 16+(row*7+c)%216, "0123456789ABCDEF"[c%8:c%8+8])
		}
	}
	return b.Bytes()
}

// BenchmarkVTFeed: what following the output for a copy's insertion point
// costs every attachment, per byte of tmux's output.
func BenchmarkVTFeed(b *testing.B) {
	p := tuiBytes(64 << 10)
	var v vt
	b.SetBytes(int64(len(p)))
	for b.Loop() {
		v.feed(p)
	}
}
