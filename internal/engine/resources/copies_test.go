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

package resources

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// typed waits until a pane shows mark-42: the command it was sent ran
// (for a pane no attachment shows).
func typed(t *testing.T, e *env, target, cmd, mark string) {
	t.Helper()
	e.srv.Must(t, "send-keys", "-t", target, strings.TrimSuffix(cmd, "\r"), "Enter")
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		return strings.Contains(e.srv.Must(t, "capture-pane", "-p", "-t", target), mark+"-42")
	}) {
		t.Fatalf("%s did not run in %s", mark, target)
	}
}

// SECURE: an attachment whose SYN said "copy":false starts no watch (no
// pipe on the session) and is handed no copy, even while
// another attachment of the terminal takes them; with only it left, the
// watch ends.
func TestTerminalProgramCopyDeclined(t *testing.T) {
	e := newEnv(t)
	copied := copiedCounter(e)
	a := e.createTerminal("a")
	l := e.lease(trm(a), protocol.ActTerminalAttach)
	s, err := e.m.openTerminalCopies(context.Background(), l, trm(a), provider.AttachControl, 80, 24, false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	out := collect(s)
	waitClients(t, e, a, 1, 3*time.Second)
	if !s.CarriesCopies() || s.WantsCopies() {
		t.Fatalf("carries %v wants %v", s.CarriesCopies(), s.WantsCopies())
	}
	time.Sleep(500 * time.Millisecond)
	if n := e.srv.Pipes(t, "lem-"+a); n != 0 || e.m.CopyWatches() != 0 {
		t.Fatalf("SECURE: an attachment that declined copies started a watch (%d pipes, %d watches)", n, e.m.CopyWatches())
	}
	if _, err := s.Write([]byte(printfSet("declined", "one"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has("one-42") }) {
		t.Fatal("no marker")
	}
	time.Sleep(300 * time.Millisecond)
	if out.has(osc("declined")) || copied(a) != 0 {
		t.Fatal("SECURE: a copy reached an attachment that declined copies")
	}
	s2, _ := e.attach(a)
	out2 := collect(s2)
	waitWatch(t, e, a, 1)
	if _, err := s2.Write([]byte(printfSet("to the taker", "two"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out2.has(osc("to the taker")) }) {
		t.Fatal("the attachment that takes copies got none")
	}
	time.Sleep(300 * time.Millisecond)
	if out.has(osc("to the taker")) {
		t.Fatal("SECURE: another attachment's watch handed a copy to one that declined")
	}
	_ = s2.Close()
	waitWatch(t, e, a, 0)
}

// SECURE: a copy is handed on only from a pane the terminal's viewers see:
// one from a window not shown (status is off, so nothing says it is there)
// reaches nothing; one from a split in the window shown does.
func TestTerminalProgramCopyVisibleOnly(t *testing.T) {
	e := newEnv(t)
	copied := copiedCounter(e)
	a := e.createTerminal("a")
	s, _ := e.attach(a)
	defer s.Close()
	out := collect(s)
	waitClients(t, e, a, 1, 3*time.Second)
	waitWatch(t, e, a, 1)
	pa := "=lem-" + a + ":"
	hidden := e.srv.Must(t, "new-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}")
	split := e.srv.Must(t, "split-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}")
	// An input (as the one that would make them) has the watch list the
	// panes again: those of the window shown are piped, and only those.
	if _, err := s.Write([]byte("\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.Pipes(t, "lem-"+a) == 2 }) {
		t.Fatalf("%d pipes, want 2", e.srv.Pipes(t, "lem-"+a))
	}
	typed(t, e, hidden, printfSet("from a hidden window", "hid"), "hid")
	typed(t, e, split, printfSet("from a split", "spl"), "spl")
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has(osc("from a split")) }) {
		t.Fatal("the copy from a split in the window shown did not arrive")
	}
	time.Sleep(300 * time.Millisecond)
	if out.has(osc("from a hidden window")) || copied(a) != 1 {
		t.Fatalf("SECURE: a copy from a window not shown was handed on (%d copies)", copied(a))
	}
}

// SECURE: a pane moved out of the terminal's session (join-pane into
// another terminal's window) keeps the watch's pipe until the watch lists
// the panes again (at the owner's next input), but a copy it prints
// meanwhile reaches nothing: the engine hands on only a copy from a pane
// of the window the terminal shows. Then its pipe is closed.
func TestTerminalProgramCopySwitchedAway(t *testing.T) {
	e := newEnv(t)
	copied := copiedCounter(e)
	a := e.createTerminal("a")
	b := e.createTerminal("b")
	s, _ := e.attach(a)
	defer s.Close()
	out := collect(s)
	waitClients(t, e, a, 1, 3*time.Second)
	waitWatch(t, e, a, 1)
	pa, pb := "=lem-"+a+":", "=lem-"+b+":"
	moved := e.srv.Must(t, "split-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}")
	if _, err := s.Write([]byte("\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.Pipes(t, "lem-"+a) == 2 }) {
		t.Fatalf("%d pipes, want 2", e.srv.Pipes(t, "lem-"+a))
	}
	e.srv.Must(t, "join-pane", "-d", "-s", moved, "-t", pb)
	if e.srv.Pipes(t, "lem-"+b) != 1 {
		t.Fatal("the moved pane is to keep the watch's pipe until the next input")
	}
	typed(t, e, moved, printfSet("from the moved pane", "mv"), "mv")
	time.Sleep(500 * time.Millisecond)
	if out.has(osc("from the moved pane")) || copied(a) != 0 {
		t.Fatalf("SECURE: a copy from a pane moved to another terminal was handed on (%d copies)", copied(a))
	}
	if _, err := s.Write([]byte("\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.Pipes(t, "lem-"+b) == 0 }) {
		t.Fatal("the moved pane kept the watch's pipe after the panes were listed again")
	}
}

// The watch reads the panes only for its window after the attachment's
// input: after a longer spell without any, a copy printed (here by a
// tmux command, not the attachment) reaches nothing, as the frame would
// drop it; the attachment's next input continues the panes before it
// reaches the program, so the copy the program makes on it is handed on.
func TestTerminalProgramCopyAfterIdle(t *testing.T) {
	e := newEnv(t)
	const window = 600 * time.Millisecond
	e.copyWindow = window
	e.restart()
	copied := copiedCounter(e)
	a := e.createTerminal("a")
	s, _ := e.attach(a)
	defer s.Close()
	out := collect(s)
	waitClients(t, e, a, 1, 3*time.Second)
	waitWatch(t, e, a, 1)
	// The pane prints while the watch reads it (a pane it has not seen
	// print is paused at its first output after the window).
	if _, err := s.Write([]byte("echo first-$((40+2))\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has("first-42") }) {
		t.Fatal("no output")
	}
	time.Sleep(window + 400*time.Millisecond)
	typed(t, e, "=lem-"+a+":", printfSet("with no input", "none"), "none")
	time.Sleep(300 * time.Millisecond)
	if out.has(osc("with no input")) || copied(a) != 0 {
		t.Fatal("a copy was read with no input for longer than the window")
	}
	// What the terminal sends of itself (a cursor report, focus, mouse
	// motion) does not open it: a program that queries would keep it open.
	if _, err := s.Write([]byte("\x1b[12;40R\x1b[I\x1b[<35;3;3M")); err != nil {
		t.Fatal(err)
	}
	e.srv.Must(t, "send-keys", "-t", "=lem-"+a+":", "C-u")
	typed(t, e, "=lem-"+a+":", printfSet("after a reply", "reply"), "reply")
	time.Sleep(300 * time.Millisecond)
	if out.has(osc("after a reply")) || copied(a) != 0 {
		t.Fatal("the terminal's own replies opened the watch")
	}
	for i := range 3 {
		text, mark := fmt.Sprintf("after idle %d", i), fmt.Sprintf("idle%d", i)
		if _, err := s.Write([]byte(printfSet(text, mark))); err != nil {
			t.Fatal(err)
		}
		if !tmuxtest.Eventually(5*time.Second, func() bool { return out.has(osc(text)) }) {
			t.Fatalf("round %d: the copy made on the first input after a quiet spell did not arrive", i)
		}
		time.Sleep(window + 400*time.Millisecond)
	}
	// What the pane printed while paused is never handed on later: tmux
	// continues a pane from now.
	if out.has(osc("with no input")) || out.has(osc("after a reply")) {
		t.Fatal("SECURE: a copy printed while the watch was paused was handed on once it read again")
	}
}

// What the terminal sends of itself does not count as the user's input:
// mouse motion and the wheel, xterm.js's replies to a program's queries
// and its focus reports. Keys, buttons, pastes, and what could be a key,
// do.
func TestUserInput(t *testing.T) {
	for _, c := range []struct {
		in   string
		want bool
	}{
		{"", false},
		{"a", true},
		{"\r", true},
		{"\x1b", true},
		{"\x1b[A", true},
		{"\x1b[1;5A", true},                     // Ctrl+Up
		{"\x1b[15~", true},                      // F5
		{"\x1b[Z", true},                        // Shift+Tab
		{"\x1b[200~text\x1b[201~", true},        // a paste
		{"\x1bP", true},                         // Alt+P
		{"\x1b]", true},                         // Alt+]
		{"\x1b[1;5R", true},                     // Ctrl+F3, or the cursor at 1;5
		{"\x1b[1;2R", true},                     // Shift+F3
		{"\x1b[<35;10;5M", false},               // motion, no button
		{"\x1b[<32;10;5M\x1b[<32;11;5M", false}, // a drag
		{"\x1b[<64;10;5M", false},               // the wheel
		{"\x1b[<65;10;5M", false},               // the wheel
		{"\x1b[<0;10;5M", true},                 // a press
		{"\x1b[<0;10;5m", true},                 // a release
		{"\x1b[<32;10;5M\x1b[<0;10;5m", true},   // a drag's end
		{"\x1b[<32;10;5Mx", true},
		{"\x1b[<32;10;5", true},           // cut short
		{"\x1b[M" + "\x40" + "!!", false}, // default encoding: motion
		{"\x1b[M" + "\x60" + "!!", false}, // default encoding: wheel
		{"\x1b[M" + " " + "!!", true},     // default encoding: a press
		{"\x1b[M" + "\x23" + "!!", true},  // default encoding: a release
		{"\x1b[M!", true},                 // cut short
		{"\x1b[<32;10;5M\x1b[M" + "\x40!!", false},
		{"\x1b[12;40R", false},                      // cursor position
		{"\x1b[1;1R", false},                        // cursor position, home
		{"\x1b[1;20R", false},                       // cursor position
		{"\x1b[?12;40R", false},                     // cursor position (DECXCPR)
		{"\x1b[0n", false},                          // status
		{"\x1b[?1;2c", false},                       // device attributes
		{"\x1b[>0;276;0c", false},                   // secondary device attributes
		{"\x1b[?2004;1$y", false},                   // a mode's state
		{"\x1b[4;1$y", false},                       // a mode's state
		{"\x1b[8;24;80t", false},                    // window size
		{"\x1b[I", false},                           // focus in
		{"\x1b[O", false},                           // focus out
		{"\x1b]11;rgb:0000/0000/0000\x1b\\", false}, // a colour
		{"\x1b]10;rgb:ffff/ffff/ffff\x07", false},   // a colour, BEL
		{"\x1bP>|xterm.js(5.5.0)\x1b\\", false},     // the terminal's name
		{"\x1bP1$r0m\x1b\\", false},                 // a setting
		{"\x1b[12;40R\x1b[I\x1b[<35;1;1M", false},   // several
		{"\x1b[12;40Ra", true},                      // and a key
		{"\x1b]11;rgb:0000/0000/0000", true},        // not ended
		{"\x1b[?1;2", true},                         // cut short
		{"\x1b[5n", true},
		{"\x1b[c", true},
		{"\x1b[I2", true},
	} {
		if got := userInput([]byte(c.in)); got != c.want {
			t.Errorf("%q: %v, want %v", c.in, got, c.want)
		}
	}
}

// SECURE: once the attachment's lease is revoked (its stream closed), no
// pipe remains on the session and a copy made afterwards reaches nothing.
func TestTerminalProgramCopyRevoked(t *testing.T) {
	e := newEnv(t)
	copied := copiedCounter(e)
	a := e.createTerminal("a")
	s, l := e.attach(a)
	out := collect(s)
	waitClients(t, e, a, 1, 3*time.Second)
	waitWatch(t, e, a, 1)
	l.end()
	if !tmuxtest.Eventually(3*time.Second, func() bool {
		return clients(e, a) == 0 && e.srv.Pipes(t, "lem-"+a) == 0 && e.m.CopyWatches() == 0
	}) {
		t.Fatalf("SECURE: after revocation %d attach clients, %d pipes, %d watches", clients(e, a), e.srv.Pipes(t, "lem-"+a), e.m.CopyWatches())
	}
	typed(t, e, "=lem-"+a+":", printfSet("after revocation", "rev"), "rev")
	time.Sleep(300 * time.Millisecond)
	if copied(a) != 0 || out.has(osc("after revocation")) {
		t.Fatal("SECURE: a copy made after revocation was handed on")
	}
}

func b64s(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

// osc is what the frame receives for a copy of text: the engine's own
// OSC 52, with the ESC byte (a typed command's echo has only "\033").
func osc(text string) string { return "\x1b]52;c;" + b64s(text) + "\x07" }

// printfSet is a shell command writing a plain OSC 52 set of text, then a
// marker the shell computes (so the echo of the command is not it).
func printfSet(text, mark string) string {
	return `printf '\033]52;c;%s\007' ` + b64s(text) + `; echo ` + mark + `-$((40+2))` + "\r"
}

func copiedCounter(e *env) func(id string) int {
	var mu sync.Mutex
	n := map[string]int{}
	e.m.hooks.copied = func(id string) { mu.Lock(); n[id]++; mu.Unlock() }
	return func(id string) int { mu.Lock(); defer mu.Unlock(); return n[id] }
}

// waitRunning waits for terminal id's watch to run, its window open or
// not.
func waitRunning(t *testing.T, e *env, id string) {
	t.Helper()
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		e.m.cpMu.Lock()
		defer e.m.cpMu.Unlock()
		w := e.m.copies[id]
		return w != nil && w.cancel != nil && w.in != nil
	}) {
		t.Fatalf("no watch of %s runs", id)
	}
}

func waitWatch(t *testing.T, e *env, id string, n int) {
	t.Helper()
	// A watch an attachment's arrival started reads from its start: its
	// pipes are open then (one started again waits for an input: waitRunning).
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		p := e.srv.Pipes(t, "lem-"+id)
		return (n > 0) == (p > 0) && e.srv.ControlClients(t, "lem-"+id) == 0
	}) {
		t.Fatalf("pipes of %s: %d, want a watch %v", id, e.srv.Pipes(t, "lem-"+id), n > 0)
	}
}

// SECURE: a program's plain OSC 52 set in a terminal reaches that
// terminal's attachment, as an OSC 52 in its output, and no other
// terminal's; a query is never forwarded and never answered; a copy made
// while nobody is attached is gone, not kept for the next attachment; and
// after an engine restart (the tmux server lives on) copies flow again
// through one new client, the old one gone.
func TestTerminalProgramCopy(t *testing.T) {
	e := newEnv(t)
	copied := copiedCounter(e)
	a := e.createTerminal("a")
	b := e.createTerminal("b")
	sa, _ := e.attach(a)
	sb, _ := e.attach(b)
	defer sb.Close()
	outA, outB := collect(sa), collect(sb)
	waitClients(t, e, a, 1, 3*time.Second)
	waitWatch(t, e, a, 1)
	waitWatch(t, e, b, 1)

	if _, err := sa.Write([]byte(printfSet("copied in a", "one"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return outA.has(osc("copied in a")) }) {
		t.Fatal("the program's copy did not reach its terminal's attachment")
	}
	if !outA.has("one-42") {
		t.Fatal("no marker")
	}
	time.Sleep(300 * time.Millisecond)
	if outB.has(b64s("copied in a")) {
		t.Fatal("SECURE: terminal A's copy reached terminal B's attachment")
	}

	// A query: nothing forwarded, nothing answered (raw, so a reply is read
	// as it comes; whatever came back within 2 s, as base64).
	cmd := `stty raw -echo; printf '\033]52;c;?\007'; r=$(timeout --foreground 2 dd bs=4096 count=1 2>/dev/null | base64 | tr -d '\n'); stty sane; echo "q[$r]-$((1+1))"` + "\r"
	if _, err := sa.Write([]byte(cmd)); err != nil {
		t.Fatal(err)
	}
	re := regexp.MustCompile(`q\[([A-Za-z0-9+/=]*)\]-2`)
	var reply string
	if !tmuxtest.Eventually(8*time.Second, func() bool {
		outA.mu.Lock()
		defer outA.mu.Unlock()
		m := re.FindStringSubmatch(outA.buf.String())
		if m != nil {
			reply = m[1]
		}
		return m != nil
	}) {
		t.Fatal("the query never finished")
	}
	if reply != "" {
		t.Fatalf("SECURE: the pane's OSC 52 query was answered: %q", reply)
	}
	if outA.has("\x1b]52;c;?") {
		t.Fatal("SECURE: a query was forwarded to the attachment")
	}

	// Nobody attached: the watch ends with the last attachment, and a copy
	// made meanwhile reaches no later one.
	before := copied(a)
	_ = sa.Close()
	waitClients(t, e, a, 0, 3*time.Second)
	waitWatch(t, e, a, 0)
	e.srv.Must(t, "send-keys", "-t", "=lem-"+a+":", strings.TrimSuffix(printfSet("while nobody watched", "two"), "\r"), "Enter")
	time.Sleep(time.Second)
	sa2, _ := e.attach(a)
	outA2 := collect(sa2)
	waitWatch(t, e, a, 1)
	if _, err := sa2.Write([]byte("echo back-$((1+1))\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return outA2.has("back-2") }) {
		t.Fatal("no output after re-attaching")
	}
	// (The screen tmux redraws on attach shows the typed command, base64
	// included, so the check is for the sequence itself.)
	if outA2.has(osc("while nobody watched")) {
		t.Fatal("SECURE: a copy made while nobody was attached reached a later attachment")
	}
	if n := copied(a); n != before {
		t.Fatalf("SECURE: a copy made while nobody was attached was handed on (%d copies, want %d)", n, before)
	}

	// Engine restart: the old watches end with the old Manager, the new
	// one watches again on attach.
	_ = sa2.Close()
	e.restart()
	waitWatch(t, e, a, 0)
	waitWatch(t, e, b, 0)
	copied = copiedCounter(e)
	sa3, _ := e.attach(a)
	defer sa3.Close()
	outA3 := collect(sa3)
	waitWatch(t, e, a, 1)
	if _, err := sa3.Write([]byte(printfSet("after restart", "three"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return outA3.has(osc("after restart")) }) {
		t.Fatal("no copy after an engine restart")
	}
	if copied(a) != 1 {
		t.Fatalf("copied %d times", copied(a))
	}

	// terminal.stop ends the watch with the attachments.
	if o := e.op("stop", resource.OpTerminalStop, trm(a), `{}`); o.State != resource.OpSucceeded {
		t.Fatalf("stop: %+v", o)
	}
	if !tmuxtest.Eventually(3*time.Second, func() bool { return e.m.CopyWatches() == 0 }) {
		t.Fatalf("watches left after stop: %d", e.m.CopyWatches())
	}
}

// Every attachment of the terminal gets the copy; and a pane copying in a
// burst is held to CopyBurst copies (then CopyRate a second).
func TestTerminalProgramCopyFanOutAndRate(t *testing.T) {
	e := newEnv(t)
	copied := copiedCounter(e)
	a := e.createTerminal("a")
	s1, _ := e.attach(a)
	defer s1.Close()
	s2, _ := e.attach(a)
	defer s2.Close()
	o1, o2 := collect(s1), collect(s2)
	waitClients(t, e, a, 2, 3*time.Second)
	waitWatch(t, e, a, 1) // one watch for both
	if _, err := s1.Write([]byte(printfSet("to both", "one"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return o1.has(osc("to both")) && o2.has(osc("to both")) }) {
		t.Fatal("the copy did not reach both attachments")
	}
	before := copied(a)
	if _, err := s1.Write([]byte(`i=0; while [ $i -lt 40 ]; do printf '\033]52;c;%s\007' QUFB; i=$((i+1)); done; echo burst-$((1+1))` + "\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return o1.has("burst-2") }) {
		t.Fatal("no burst marker")
	}
	time.Sleep(time.Second)
	n := copied(a) - before
	o1.mu.Lock()
	inOut := strings.Count(o1.buf.String(), "\x1b]52;c;QUFB\x07")
	o1.mu.Unlock()
	// The loop takes well under a second: at most the burst and what the
	// rate refills meanwhile.
	if n < 1 || n > CopyBurst+CopyRate || inOut != n {
		t.Fatalf("SECURE: a burst of 40 copies handed on %d (in the output %d), want 1 to %d", n, inOut, CopyBurst+CopyRate)
	}
}

// tail reads a stream, keeping only its last bytes, and notes whether
// each wanted string has gone by.
type tail struct {
	mu    sync.Mutex
	last  []byte
	n     int64
	found map[string]bool
}

func watchTail(r io.Reader, want ...string) *tail {
	t := &tail{found: map[string]bool{}}
	for _, w := range want {
		t.found[w] = false
	}
	go func() {
		b := make([]byte, 64<<10)
		for {
			k, err := r.Read(b)
			t.mu.Lock()
			t.n += int64(k)
			t.last = append(t.last, b[:k]...)
			for w := range t.found {
				if bytes.Contains(t.last, []byte(w)) {
					t.found[w] = true
				}
			}
			if len(t.last) > 4096 {
				t.last = append(t.last[:0], t.last[len(t.last)-4096:]...)
			}
			t.mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	return t
}

func (t *tail) has(w string) bool { t.mu.Lock(); defer t.mu.Unlock(); return t.found[w] }

// A pane printing fast is not held back by the watch, whose reads are
// rate-limited (tmux pauses the pane for the watch's client instead, and
// the watch continues it); copies flow again after the flood. Output in
// about the second after a flood that outran the watch is queued behind
// what tmux still holds for it and discarded with it, so the copy comes
// once the pane has settled (a second after the flood), on an input of
// its own.
func TestTerminalProgramCopyUnderFlood(t *testing.T) {
	e := newEnv(t)
	a := e.createTerminal("a")
	s, _ := e.attach(a)
	defer s.Close()
	out := watchTail(s, "flood-42", "settle-42", "after-42", osc("after the flood"))
	waitClients(t, e, a, 1, 3*time.Second)
	waitWatch(t, e, a, 1)
	const size = 60 << 20
	t0 := time.Now()
	if _, err := s.Write([]byte(`yes 0123456789012345678901234567890123456789012345678901234567890123456789 | head -c ` +
		strconv.Itoa(size) + `; echo flood-$((40+2))` + "\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(60*time.Second, func() bool { return out.has("flood-42") }) {
		t.Fatalf("the flood did not finish in 60 s (%d bytes read)", out.n)
	}
	el := time.Since(t0)
	t.Logf("%d MB printed in %v with the watch", size>>20, el.Round(time.Millisecond))
	if _, err := s.Write([]byte("sleep 1; echo settle-$((40+2))\r")); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(10*time.Second, func() bool { return out.has("settle-42") }) {
		t.Fatal("the pane did not settle")
	}
	// The copy is made on an input of its own, as a user's would be.
	if _, err := s.Write([]byte(printfSet("after the flood", "after"))); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(10*time.Second, func() bool { return out.has("after-42") && out.has(osc("after the flood")) }) {
		t.Fatal("no copy after the flood (a paused pane not continued?)")
	}
	if el > 45*time.Second {
		t.Fatalf("the watched flood took %v", el)
	}
}
