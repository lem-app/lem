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

package tmux

import (
	"bytes"
	"context"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// escapes lists the escape sequences in b, each as its kind: "sgr" for
// CSI ... m, otherwise the bytes after ESC up to 8.
func escapes(b []byte) map[string]int {
	sgr := regexp.MustCompile(`^\x1b\[[0-9;:]*m`)
	out := map[string]int{}
	for i := bytes.IndexByte(b, 0x1b); i >= 0; {
		if m := sgr.Find(b[i:]); m != nil {
			out["sgr"]++
		} else {
			out[strconv.Quote(string(b[i+1:min(len(b), i+9)]))]++
		}
		j := bytes.IndexByte(b[i+1:], 0x1b)
		if j < 0 {
			break
		}
		i += 1 + j
	}
	return out
}

// History is the pane's history and screen, colours kept, wrapped lines
// joined, and nothing a program wrote but its characters; reading it
// leaves the pane as it was.
func TestHistory(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	create(t, p, id)
	ctx := context.Background()
	tgt := "=lem-" + id + ":"
	v, _ := p.cfg.Runner.Version(ctx)
	t.Logf("%s", v)
	long := strings.Repeat("0123456789", 30) // wider than the pane: wraps
	s.Must(t, "send-keys", "-t", tgt, "seq 1 300; printf '\\033[1;31mred\\033[0m plain \\344\\270\\255\\346\\226\\207 end\\n'; "+
		"printf '\\033]52;c;U0VDUkVU\\a\\033]0;TITLE-X\\a\\033]8;;https://example.com/\\alink\\033]8;;\\a\\n'; "+
		"echo "+long, "Enter")
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		h, err := p.History(ctx, id)
		return err == nil && bytes.Contains(h.Text, []byte(long+"\n"))
	}) {
		t.Fatal("no history")
	}
	h, err := p.History(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if h.Alt || h.Cut {
		t.Fatalf("alt %v cut %v", h.Alt, h.Cut)
	}
	text := string(h.Text)
	var seq []string
	for i := 1; i <= 300; i++ {
		seq = append(seq, strconv.Itoa(i))
	}
	if !strings.Contains(text, "\n"+strings.Join(seq, "\n")+"\n") {
		t.Fatalf("the numbered lines are not there in order:\n%.400q", text)
	}
	if !regexp.MustCompile(`\x1b\[[0-9;]*1[;m][^\n]*red`).MatchString(text) || !strings.Contains(text, "中文 end") {
		t.Fatalf("colour or wide characters lost: %q", text[strings.Index(text, "300\n"):])
	}
	if !strings.Contains(text, "\n"+long+"\n") {
		t.Fatal("the wrapped line is not one line")
	}
	if !strings.HasSuffix(text, "\n") {
		t.Fatal("the last line is not ended")
	}
	esc := escapes(h.Text)
	t.Logf("escapes: %v", esc)
	osc8, st := 0, 0
	for k, n := range esc {
		// tmux 3.4 and later keep a hyperlink (OSC 8) per cell and end each
		// with ST (ESC \), no more ST than OSC 8; the frame renders SGR only
		// and drops the rest. (Seen on 3.4 to 3.8 when the Go workflow's
		// tmux 3.8 job first ran this; CI's 3.3a has no hyperlinks.)
		switch {
		case k == "sgr":
		case strings.HasPrefix(k, `"]8;`):
			osc8 += n
		case strings.HasPrefix(k, `"\\`):
			st += n
		default:
			t.Fatalf("SECURE: the history carries an escape the program wrote: %s", k)
		}
	}
	if st > osc8 {
		t.Fatalf("SECURE: %d ST, %d OSC 8", st, osc8)
	}
	// (The command line itself, echoed by the shell, names them as text.)
	if strings.Contains(text, "\x1b]52") || strings.Contains(text, "\x1b]0;") {
		t.Fatal("SECURE: the history carries the program's OSC 52 or title")
	}
	if st := paneState(t, s, id); st != "0 " {
		t.Fatalf("SECURE: reading the history changed the pane (another viewer's view): %q", st)
	}

	// The argv: fixed, the exact target, no shell.
	a := p.rec.find("capture-pane")
	if !slices.Equal(a, historyArgs(tgt)) {
		t.Fatalf("argv %q", a)
	}

	// A full history: up to 10000 lines (history-limit; tmux drops a tenth
	// of them at a time when it is reached) plus the screen, in one call.
	s.Must(t, "send-keys", "-t", tgt, "clear; seq 1 12000", "Enter")
	if !tmuxtest.Eventually(10*time.Second, func() bool {
		n, _ := strconv.Atoi(s.Must(t, "display-message", "-p", "-t", tgt, "#{history_size}"))
		return n >= 9000 && strings.Contains(s.Must(t, "capture-pane", "-p", "-t", tgt), "12000")
	}) {
		t.Fatal("history not full")
	}
	t0 := time.Now()
	h, err = p.History(ctx, id)
	took := time.Since(t0)
	if err != nil {
		t.Fatal(err)
	}
	lines := bytes.Count(h.Text, []byte("\n"))
	t.Logf("full history: %d lines, %d bytes, read in %v", lines, len(h.Text), took)
	if lines < 9000 || lines > 10000+200 || !bytes.Contains(h.Text, []byte("\n12000\n")) {
		t.Fatalf("full history: %d lines", lines)
	}

	// A full-screen program: no history.
	s.Must(t, "send-keys", "-t", tgt, "printf '\\033[?1049h'; sleep 30", "Enter")
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		return s.Must(t, "display-message", "-p", "-t", tgt, "#{alternate_on}") == "1"
	}) {
		t.Fatal("no alternate screen")
	}
	h, err = p.History(ctx, id)
	if err != nil || !h.Alt || len(h.Text) != 0 {
		t.Fatalf("alternate screen: %+v %v", h, err)
	}
}

func TestHistoryTarget(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	if _, err := p.History(context.Background(), "trm_bad"); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Fatalf("bad id: %v", err)
	}
	if _, err := p.History(context.Background(), newID()); err == nil {
		t.Fatal("no such session: no error")
	}
}

func TestParseHistory(t *testing.T) {
	for _, c := range []struct {
		out  string
		cut  bool
		text string
		alt  bool
		err  bool
	}{
		{"a\nb\n0 3.8\n", false, "a\nb\n", false, false},
		{"a\nb\n0 3.8", false, "a\nb\n", false, false},
		{"a\nb\n1 3.8\n", false, "", true, false},
		{"rtial\nb\n0 3.8\n", true, "b\n", false, false},
		{"rtial\n0 3.8\n", true, "", false, false},
		{"0 3.8\n", false, "", false, false},
		{"a\nb\n", false, "", false, true},
		{"", false, "", false, true},
		{"1\n", false, "", true, false},
		// Before 3.3, each line is the pane's width: trailing spaces go.
		{"a b  \n \x1b[31mx\x1b[0m  \n  \n0 3.2a\n", false, "a b\n \x1b[31mx\x1b[0m\n\n", false, false},
		{"tial  \nb  \n0 3.2a\n", true, "b\n", false, false},
		// From 3.3, a line ends at its last cell used: kept as it is.
		{"a  \n0 3.3a\n", false, "a  \n", false, false},
		{"a  \n0 next-3.9\n", false, "a  \n", false, false},
	} {
		h, err := parseHistory([]byte(c.out), c.cut)
		if (err != nil) != c.err || string(h.Text) != c.text || h.Alt != c.alt || (err == nil && h.Cut != c.cut) {
			t.Errorf("%q cut %v: %+v %v", c.out, c.cut, h, err)
		}
	}
}

func TestTailWriter(t *testing.T) {
	w := &tailWriter{max: 4}
	for _, s := range []string{"ab", "cd", "efghij", "k"} {
		_, _ = w.Write([]byte(s))
		if len(w.buf) > 8 {
			t.Fatalf("holds %d", len(w.buf))
		}
	}
	b, cut := w.bytes()
	if string(b) != "hijk" || !cut {
		t.Fatalf("%q %v", b, cut)
	}
	w = &tailWriter{max: 4}
	_, _ = w.Write([]byte("abc"))
	if b, cut := w.bytes(); string(b) != "abc" || cut {
		t.Fatalf("%q %v", b, cut)
	}
}
