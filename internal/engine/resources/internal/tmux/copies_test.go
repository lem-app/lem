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
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/osc52"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
)

// The control client's argv is fixed but for the exact session of a
// validated terminal ID: nothing a pane writes reaches it.
func TestCopyArgs(t *testing.T) {
	got := copyArgs("/run/user/1000/lem-tmux/tmux.sock", "trm_X")
	want := []string{"-N", "-u", "-S", "/run/user/1000/lem-tmux/tmux.sock", "-C", "attach-session", "-f", "ignore-size,pause-after=1", "-t", "=lem-trm_X"}
	if !slices.Equal(got, want) {
		t.Fatalf("argv %q", got)
	}
	p := New(Config{Runner: &ExecRunner{Bin: "/bin/false"}, Bin: "/bin/false", Supervisor: func() error { return nil }})
	if err := p.WatchCopies(context.Background(), "trm_x;kill-server", nil, func(string, []byte) {}); err == nil {
		t.Fatal("a bad terminal ID was accepted")
	}
}

// chunkReader returns its input in pieces of the given sizes.
type chunkReader struct {
	b []byte
	n []int
	i int
}

func (c *chunkReader) Read(p []byte) (int, error) {
	if len(c.b) == 0 {
		return 0, io.EOF
	}
	k := min(len(p), len(c.b), c.n[c.i%len(c.n)])
	c.i++
	copy(p, c.b[:k])
	c.b = c.b[k:]
	return k, nil
}

func runCtl(t *testing.T, session string, in string, chunks ...int) (emits []string, sent []string, err error) {
	t.Helper()
	if len(chunks) == 0 {
		chunks = []int{1 << 20}
	}
	cr := newCtlReader(session, func(_ string, b []byte) { emits = append(emits, string(b)) }, func(s string) error { sent = append(sent, s); return nil }, time.Hour)
	err = cr.run(&chunkReader{b: []byte(in), n: chunks})
	if errors.Is(err, io.EOF) {
		err = nil
	}
	return emits, sent, err
}

// esc is tmux's control-mode escaping: bytes below 0x20 and '\' as \ooo.
func esc(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if c := s[i]; c < ' ' || c == '\\' {
			fmt.Fprintf(&b, "\\%03o", c)
		} else {
			b.WriteByte(c)
		}
	}
	return b.String()
}

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func set(s string) string { return "\x1b]52;c;" + b64(s) + "\x07" }

func TestCtlReader(t *testing.T) {
	const ready = "%begin 1 2 0\n%end 1 2 0\n%session-changed $0 lem-trm_A\n"
	for _, c := range []struct {
		name  string
		in    string
		emits []string
		sent  []string
		err   error
	}{
		{"set", ready + "%output %0 " + esc("ls\r\n"+set("one")+"$ ") + "\n", []string{b64("one")}, nil, nil},
		{"extended", ready + "%extended-output %3 12 : " + esc(set("two")) + "\n", []string{b64("two")}, nil, nil},
		{"ST form", ready + "%output %0 " + esc("\x1b]52;c;"+b64("st")+"\x1b\\") + "\n", []string{b64("st")}, nil, nil},
		{"query", ready + "%output %0 " + esc("\x1b]52;c;?\x07") + "\n", nil, nil, nil},
		{"before the session is named", "%output %0 " + esc(set("early")) + "\n" + ready, nil, nil, nil},
		{"split over lines of one pane", ready + "%output %0 " + esc("\x1b]52;c;"+b64("joined")[:4]) + "\n%output %0 " + esc(b64("joined")[4:]+"\x07") + "\n", []string{b64("joined")}, nil, nil},
		{"another pane's bytes do not complete it", ready + "%output %0 " + esc("\x1b]52;c;QUFB") + "\n%output %1 " + esc("QUFB\x07") + "\n", nil, nil, nil},
		{"inside a command reply", ready + "%begin 3 4 1\n%output %0 " + esc(set("block")) + "\n%end 3 4 1\n", nil, nil, nil},
		{"pause: continued, and the set in progress cut", ready + "%output %0 " + esc("\x1b]52;c;QUFB") + "\n%pause %0\n%output %0 " + esc("QUFB\x07") + "\n",
			nil, []string{"refresh-client -A '%0:continue'"}, nil},
		{"pause with junk", ready + "%pause %0'; kill-server\n%pause %x\n%pause %12345678901\n", nil, nil, nil},
		{"bad pane id", ready + "%output %0x " + esc(set("x")) + "\n%output 0 " + esc(set("x")) + "\n%output %01234567890 " + esc(set("x")) + "\n", nil, nil, nil},
		{"switched to another session", ready + "%session-changed $1 lem-trm_B\n%output %4 " + esc(set("other")) + "\n", nil, nil, errWrongSession},
		{"attached to another session", "%session-changed $1 lem-trm_B\n", nil, nil, errWrongSession},
		{"a backslash in output", ready + "%output %0 " + esc("a\\b"+set("bs")) + "\n", []string{b64("bs")}, nil, nil},
	} {
		for _, chunks := range [][]int{nil, {1}, {7, 3}} {
			emits, sent, err := runCtl(t, "lem-trm_A", c.in, chunks...)
			if !slices.Equal(emits, c.emits) || !slices.Equal(sent, c.sent) || !errors.Is(err, c.err) && !(err == nil && c.err == nil) {
				t.Errorf("SECURE: %s (chunks %v): emits %q sent %q err %v; want %q %q %v", c.name, chunks, emits, sent, err, c.emits, c.sent, c.err)
			}
		}
	}
}

// A line longer than the reader's buffer is read in pieces: the largest
// set, with its escapes falling across every piece boundary, is taken.
func TestCtlReaderLongLines(t *testing.T) {
	payload := strings.Repeat("QUFB", osc52.MaxPayload/4)
	for pad := 0; pad < 14; pad++ {
		// The escapes \015\012\033 fall across the first piece's end
		// (ctlLineBuf bytes), one offset after another.
		line := "%output %0 " + strings.Repeat("x", ctlLineBuf-len("%output %0 ")-8+pad) + esc("\r\n\x1b]52;c;"+payload+"\x07\r\n") + "\n"
		emits, _, err := runCtl(t, "lem-trm_A", "%session-changed $0 lem-trm_A\n"+line+line, 4096)
		if err != nil || len(emits) != 2 || emits[0] != payload {
			t.Fatalf("pad %d: %d emits, err %v", pad, len(emits), err)
		}
	}
}

type copies struct {
	mu    sync.Mutex
	got   []string
	panes map[string]string // base64 -> the pane named
	in    provider.CopyInput
}

func (c *copies) started(in provider.CopyInput) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.in = in
}

// input tells the watch of a user's input, as the engine does before it
// writes one.
func (c *copies) input() {
	c.mu.Lock()
	in := c.in
	c.mu.Unlock()
	in.Input()
}

func (c *copies) emit(pane string, b []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.got = append(c.got, string(b))
	if c.panes == nil {
		c.panes = map[string]string{}
	}
	c.panes[string(b)] = pane
}
func (c *copies) pane(b64 string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.panes[b64]
}
func (c *copies) has(s string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Contains(c.got, s)
}
func (c *copies) list() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.got)
}

// Against the real tmux, with set-clipboard off: a set from the initial
// pane, a split and a later window reaches the watch; a query and another
// session's set do not; tmux keeps no buffer; the client goes when the
// watch ends.
func TestWatchCopies(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	a, b := newID(), newID()
	create(t, p, a)
	create(t, p, b)
	ctx, cancel := context.WithCancel(context.Background())
	var got copies
	done := make(chan error, 1)
	go func() { done <- p.WatchCopies(ctx, a, got.started, got.emit) }()
	if !tmuxtest.Eventually(3*time.Second, func() bool { return s.ControlClients(t, "lem-"+a) == 1 }) {
		t.Fatal("no control client")
	}
	if n := s.Clients(t, "lem-"+a); n != 0 {
		t.Fatalf("%d ordinary clients", n)
	}
	time.Sleep(200 * time.Millisecond) // attached, and %session-changed read
	pa := "=lem-" + a + ":"
	printf := func(target, text string) {
		got.input()
		s.Must(t, "send-keys", "-t", target, "printf '\\033]52;c;%s\\007' "+b64(text), "Enter")
	}
	printf(pa, "from the initial pane")
	split := s.Must(t, "split-window", "-t", pa, "-P", "-F", "#{pane_id}")
	win := s.Must(t, "new-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}")
	printf(split, "from a split")
	printf(win, "from a window not shown")
	s.Must(t, "send-keys", "-t", pa, "printf '\\033]52;c;?\\007'", "Enter")
	printf("=lem-"+b+":", "from another terminal")
	for _, want := range []string{"from the initial pane", "from a split", "from a window not shown"} {
		if !tmuxtest.Eventually(5*time.Second, func() bool { return got.has(b64(want)) }) {
			t.Fatalf("%q not seen; got %q", want, got.list())
		}
	}
	if pn := got.pane(b64("from a split")); pn != split {
		t.Fatalf("the split's copy named pane %q, want %q", pn, split)
	}
	time.Sleep(300 * time.Millisecond)
	for _, c := range got.list() {
		if c == "?" || c == b64("from another terminal") {
			t.Fatalf("SECURE: the watch emitted %q", c)
		}
	}
	if bufs := s.Must(t, "list-buffers"); bufs != "" {
		t.Fatalf("SECURE: tmux kept a buffer: %q", bufs)
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("WatchCopies: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("WatchCopies did not end with its context")
	}
	if !tmuxtest.Eventually(time.Second, func() bool { return s.ControlClients(t, "lem-"+a) == 0 }) {
		t.Fatal("the control client outlived the watch")
	}
}

// The watch reads the panes only for its window after an input (and from
// its start): once that has passed, tmux has the panes it saw print paused
// for the client, sends it their output no more (so escapes none of it),
// and a set printed then reaches nothing. An input continues them before
// it returns, so a set the program writes on it is read.
func TestWatchCopiesGate(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	const window = 600 * time.Millisecond
	p.cfg.CopyInputWindow = window
	a := newID()
	create(t, p, a)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var got copies
	go func() { _ = p.WatchCopies(ctx, a, got.started, got.emit) }()
	if !tmuxtest.Eventually(3*time.Second, func() bool { return s.ControlClients(t, "lem-"+a) == 1 }) {
		t.Fatal("no control client")
	}
	time.Sleep(200 * time.Millisecond)
	pa := "=lem-" + a + ":"
	printf := func(text string) {
		s.Must(t, "send-keys", "-t", pa, "printf '\\033]52;c;%s\\007' "+b64(text), "Enter")
	}
	printf("at the start")
	if !tmuxtest.Eventually(3*time.Second, func() bool { return got.has(b64("at the start")) }) {
		t.Fatal("a set within the window from the start was not read")
	}
	time.Sleep(window + 300*time.Millisecond)
	printf("with no input")
	time.Sleep(500 * time.Millisecond)
	if got.has(b64("with no input")) {
		t.Fatal("the pane was read with no input for longer than the window")
	}
	for i := range 5 {
		t0 := time.Now()
		got.input()
		if d := time.Since(t0); d > copyOpenWait+50*time.Millisecond {
			t.Fatalf("Input took %v", d)
		}
		want := fmt.Sprintf("on input %d", i)
		printf(want)
		if !tmuxtest.Eventually(3*time.Second, func() bool { return got.has(b64(want)) }) {
			t.Fatalf("the set written on input %d was not read", i)
		}
		time.Sleep(window + 300*time.Millisecond)
	}
	// What a pane printed while paused is never read later: tmux
	// continues a pane from now, discarding what it held.
	if got.has(b64("with no input")) {
		t.Fatal("SECURE: a set printed while the gate was closed was read once it opened")
	}
}

// SECURE: a watch whose client is moved to another session (switch-client
// from any pane) ends there: no copy of that session reaches this
// terminal's watch.
func TestWatchCopiesSwitchedAway(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	a, b := newID(), newID()
	create(t, p, a)
	create(t, p, b)
	var got copies
	done := make(chan error, 1)
	go func() { done <- p.WatchCopies(context.Background(), a, nil, got.emit) }()
	if !tmuxtest.Eventually(3*time.Second, func() bool { return s.ControlClients(t, "lem-"+a) == 1 }) {
		t.Fatal("no control client")
	}
	time.Sleep(200 * time.Millisecond)
	name := s.Must(t, "list-clients", "-t", "=lem-"+a, "-F", "#{client_name}")
	s.Must(t, "switch-client", "-c", name, "-t", "=lem-"+b)
	s.Must(t, "send-keys", "-t", "=lem-"+b+":", "printf '\\033]52;c;%s\\007' "+b64("from b"), "Enter")
	select {
	case err := <-done:
		if !errors.Is(err, errWrongSession) {
			t.Fatalf("WatchCopies: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("SECURE: the watch went on in another session")
	}
	if got.has(b64("from b")) {
		t.Fatal("SECURE: another session's copy reached the watch")
	}
}

// SECURE: a copy is handed on only from a pane the terminal's viewers see:
// the session's current window, not hidden by another pane's zoom. The
// check is one list-panes with a fixed argv, and takes only a pane ID in
// tmux's own form.
func TestPaneVisible(t *testing.T) {
	if got, want := visibleArgs("trm_X"), []string{"list-panes", "-t", "=lem-trm_X:", "-F", "#{pane_id} #{pane_active} #{window_zoomed_flag}"}; !slices.Equal(got, want) {
		t.Fatalf("argv %q", got)
	}
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	a, b := newID(), newID()
	create(t, p, a)
	create(t, p, b)
	ctx := context.Background()
	pa := "=lem-" + a + ":"
	first := s.Must(t, "display-message", "-p", "-t", pa, "#{pane_id}")
	split := s.Must(t, "split-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}")
	hidden := s.Must(t, "new-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}")
	other := s.Must(t, "display-message", "-p", "-t", "=lem-"+b+":", "#{pane_id}")
	check := func(pane string, want bool, why string) {
		t.Helper()
		got, err := p.PaneVisible(ctx, a, pane)
		if err != nil || got != want {
			t.Fatalf("SECURE: %s (%s): visible %v err %v, want %v", why, pane, got, err, want)
		}
	}
	check(first, true, "the current window's first pane")
	check(split, true, "a split in the current window")
	check(hidden, false, "a window not shown")
	check(other, false, "another terminal's pane")
	check("%999999", false, "no such pane")
	s.Must(t, "resize-pane", "-Z", "-t", first)
	check(first, true, "the zoomed pane")
	check(split, false, "a pane hidden by another's zoom")
	s.Must(t, "resize-pane", "-Z", "-t", first)
	s.Must(t, "select-window", "-t", hidden)
	check(hidden, true, "the window now shown")
	check(first, false, "the window no longer shown")
	for _, bad := range []string{"", "%", "1", "%1;kill-server", "%1 ", "%12345678901"} {
		if _, err := p.PaneVisible(ctx, a, bad); err == nil {
			t.Fatalf("SECURE: pane %q was accepted", bad)
		}
	}
	if _, err := p.PaneVisible(ctx, "trm_x;kill-server", first); err == nil {
		t.Fatal("SECURE: a bad terminal ID was accepted")
	}
}

// Program copy needs tmux's pause-after (3.2): an older tmux is not watched.
func TestCopiesVersion(t *testing.T) {
	for v, want := range map[string]bool{
		"tmux 3.1c": false, "tmux 2.9a": false, "tmux 3.2": true, "tmux 3.2a": true,
		"tmux 3.3a": true, "tmux 3.5a": true, "tmux 4.0": true, "tmux next-3.6": true, "tmux master": true,
	} {
		if got := copiesVersionOK(v); got != want {
			t.Errorf("%q: %v, want %v", v, got, want)
		}
	}
	p := New(Config{Runner: fixedVersion("tmux 3.1c"), Bin: "/bin/false", Supervisor: func() error { return nil }})
	if p.CopiesSupported(context.Background()) {
		t.Fatal("tmux 3.1c: supported")
	}
	if err := p.WatchCopies(context.Background(), newID(), nil, func(string, []byte) {}); !errors.Is(err, provider.ErrCopiesUnsupported) {
		t.Fatalf("tmux 3.1c: WatchCopies %v", err)
	}
}

// A watch ends its client by a kill, never by closing the client's stdin:
// tmux (3.2 to 3.5) aborts, "not enough data" in control.c, and every
// session goes with it, when a control client that holds output it has not
// written leaves by its stdin's end while an attached pane prints (the
// pane's next read skips the leaving client and moves its offsets past
// that output, which the client's next write then reads). Measured on
// 3.3a with a TUI redrawing at 500 KB/s: the server went within about 30
// such ends. A stand-in client records whether its stdin ended while it
// lived.
func TestWatchCopiesEndsClientByKill(t *testing.T) {
	dir := t.TempDir()
	log := filepath.Join(dir, "stdin-ended")
	bin := filepath.Join(dir, "tmux")
	script := "#!/bin/sh\nfor a in \"$@\"; do last=$a; done\n" +
		"echo '%begin 1 1 0'; echo '%end 1 1 0'; echo \"%session-changed \\$1 ${last#=}\"\n" +
		"while read -r line; do :; done\necho ended > " + log + "\n"
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	p := New(Config{Runner: fixedVersion("tmux 3.3a"), Bin: bin, Sock: filepath.Join(dir, "sock"), Supervisor: func() error { return nil }, Env: []string{"PATH=" + os.Getenv("PATH")}})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- p.WatchCopies(ctx, newID(), nil, func(string, []byte) {}) }()
	time.Sleep(300 * time.Millisecond)
	select {
	case err := <-done:
		t.Fatalf("the watch ended by itself: %v", err)
	default:
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("the watch did not end with its context")
	}
	time.Sleep(100 * time.Millisecond)
	if _, err := os.Stat(log); err == nil {
		t.Fatal("the watch ended its client by closing its stdin (tmux then aborts if the client holds unsent output)")
	}
}

// A client whose stdout outlives it (here a child of its holds it) does
// not hold a watch that has ended (its client moved to another session)
// past copyDrainWait: the engine's ends are left to a reader that closes
// them at the stdout's end.
func TestWatchCopiesEndBounded(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "child")
	bin := filepath.Join(dir, "tmux")
	script := "#!/bin/sh\nfor a in \"$@\"; do last=$a; done\n" +
		"echo '%begin 1 1 0'; echo '%end 1 1 0'; echo \"%session-changed \\$1 ${last#=}\"\n" +
		"sleep 30 & echo $! > " + pidFile + "\necho '%session-changed $2 other'\nwhile read -r line; do :; done\n"
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if b, err := os.ReadFile(pidFile); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(b))); err == nil {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
	}()
	p := New(Config{Runner: fixedVersion("tmux 3.3a"), Bin: bin, Sock: filepath.Join(dir, "sock"), Supervisor: func() error { return nil }, Env: []string{"PATH=" + os.Getenv("PATH")}})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- p.WatchCopies(ctx, newID(), nil, func(string, []byte) {}) }()
	defer cancel()
	select {
	case err := <-done:
		if !errors.Is(err, errWrongSession) {
			t.Fatalf("the watch ended with %v", err)
		}
	case <-time.After(copyDrainWait + 3*time.Second):
		t.Fatal("the watch's end waited on a stdout that does not end")
	}
}

// An input waits for tmux's reply to the continues of the opening that
// came before it, whoever's input that was: a second attachment's
// keystroke does not outrun them.
func TestCopyGateInputWaitsForOpening(t *testing.T) {
	var mu sync.Mutex
	var sent []string
	g := newCopyGate(func(s string) error { mu.Lock(); defer mu.Unlock(); sent = append(sent, s); return nil }, 30*time.Millisecond)
	defer g.stop()
	if err := g.output("%0"); err != nil {
		t.Fatal(err)
	}
	if !tmuxtest.Eventually(time.Second, func() bool { mu.Lock(); defer mu.Unlock(); return len(sent) == 1 }) {
		t.Fatal("the gate did not close")
	}
	g.mu.Lock()
	g.window = time.Hour // open from here on
	g.mu.Unlock()
	g.replied()
	first := make(chan struct{})
	go func() { g.Input(); close(first) }()
	if !tmuxtest.Eventually(time.Second, func() bool { mu.Lock(); defer mu.Unlock(); return len(sent) == 2 }) {
		t.Fatal("no continue")
	}
	second := make(chan struct{})
	go func() { g.Input(); close(second) }()
	select {
	case <-second:
		t.Fatal("an input went on before tmux's reply to the opening's continue")
	case <-time.After(40 * time.Millisecond):
	}
	g.replied()
	for _, c := range []chan struct{}{first, second} {
		select {
		case <-c:
		case <-time.After(time.Second):
			t.Fatal("an input still waits after the reply")
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if want := []string{"refresh-client -A '%0:pause'", "refresh-client -A '%0:continue'"}; !slices.Equal(sent, want) {
		t.Fatalf("sent %q, want %q", sent, want)
	}
}

// A command that cannot be sent (the gate closing, an input opening it)
// ends the watch's reader with its error, so that the watch starts again
// with a fresh gate; no other is tried, and an input does not wait.
func TestCopyGateSendFailureEndsReader(t *testing.T) {
	var mu sync.Mutex
	tries := 0
	failing := errors.New("write |1: broken pipe")
	cr := newCtlReader("lem-trm_A", func(string, []byte) {}, func(string) error {
		mu.Lock()
		defer mu.Unlock()
		tries++
		return failing
	}, 30*time.Millisecond)
	r, w := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- cr.run(r) }()
	_, _ = io.WriteString(w, "%begin 1 2 0\n%end 1 2 0\n%session-changed $0 lem-trm_A\n%output %0 "+esc("text")+"\n%output %1 "+esc("text")+"\n")
	time.Sleep(150 * time.Millisecond) // the gate closes: its pause fails
	t0 := time.Now()
	cr.g.Input()
	if d := time.Since(t0); d > 20*time.Millisecond {
		t.Fatalf("Input waited %v on a failed gate", d)
	}
	_, _ = io.WriteString(w, "%window-add @1\n")
	select {
	case err := <-done:
		if !errors.Is(err, failing) {
			t.Fatalf("the reader ended with %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("the reader goes on after a failed command")
	}
	mu.Lock()
	defer mu.Unlock()
	if tries != 1 {
		t.Fatalf("%d commands tried, want 1", tries)
	}
}

// The client's keeper holds a copy of the engine's end of each of the
// client's pipes, and the engine's life pipe; the client holds none of
// them (only its own ends), so neither pipe ends while the keeper lives,
// whatever becomes of the engine.
func TestWatchCopiesKeeperHoldsPipes(t *testing.T) {
	if _, err := os.Stat("/proc/self/fd"); err != nil {
		t.Skip("no /proc")
	}
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	a := newID()
	create(t, p, a)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = p.WatchCopies(ctx, a, nil, func(string, []byte) {}) }()
	if !tmuxtest.Eventually(3*time.Second, func() bool { return s.ControlClients(t, "lem-"+a) == 1 }) {
		t.Fatal("no control client")
	}
	time.Sleep(200 * time.Millisecond)
	var pid string
	for _, l := range strings.Split(s.Must(t, "list-clients", "-t", "=lem-"+a, "-F", "#{client_control_mode} #{client_pid}"), "\n") {
		if v, ok := strings.CutPrefix(l, "1 "); ok {
			pid = v
		}
	}
	stat, err := os.ReadFile("/proc/" + pid + "/stat")
	if err != nil {
		t.Fatal(err)
	}
	f := strings.Fields(string(stat[bytes.LastIndexByte(stat, ')')+1:]))
	keeper := f[1]
	if keeper != strconv.Itoa(os.Getpid()) {
		if cmd, _ := os.ReadFile("/proc/" + keeper + "/cmdline"); !strings.HasPrefix(string(cmd), copyShell+"\x00-c\x00") {
			t.Fatalf("the client's parent %s is %q", keeper, cmd)
		}
	} else {
		t.Fatal("the client is the engine's own child: no keeper")
	}
	link := func(pid string, fd int) string {
		l, _ := os.Readlink(fmt.Sprintf("/proc/%s/fd/%d", pid, fd))
		return l
	}
	in, out := link(pid, 0), link(pid, 1)
	if !strings.HasPrefix(in, "pipe:") || !strings.HasPrefix(out, "pipe:") {
		t.Fatalf("client %s: stdin %q, stdout %q", pid, in, out)
	}
	if link(keeper, 3) != in || link(keeper, 4) != out || !strings.HasPrefix(link(keeper, 5), "pipe:") {
		t.Fatalf("the keeper holds fd 3 %q, 4 %q, 5 %q; the client's stdin is %q, stdout %q",
			link(keeper, 3), link(keeper, 4), link(keeper, 5), in, out)
	}
	for _, fd := range []int{0, 1, 2} {
		if l := link(keeper, fd); l == in || l == out {
			t.Fatalf("the keeper still holds the client's own end at fd %d", fd)
		}
	}
	ents, _ := os.ReadDir("/proc/" + pid + "/fd")
	for _, e := range ents {
		fd, _ := strconv.Atoi(e.Name())
		if l := link(pid, fd); fd > 2 && (l == in || l == out || l == link(keeper, 5)) {
			t.Fatalf("the client holds fd %d: %q", fd, l)
		}
	}
	// The client takes HUP and TERM (it leaves cleanly on a service
	// manager's stop), though its keeper ignores them; and it is in the
	// keeper's process group, not the engine's.
	status, _ := os.ReadFile("/proc/" + pid + "/status")
	var ign, cgt uint64
	for _, l := range strings.Split(string(status), "\n") {
		if v, ok := strings.CutPrefix(l, "SigIgn:"); ok {
			ign, _ = strconv.ParseUint(strings.TrimSpace(v), 16, 64)
		}
		if v, ok := strings.CutPrefix(l, "SigCgt:"); ok {
			cgt, _ = strconv.ParseUint(strings.TrimSpace(v), 16, 64)
		}
	}
	for _, sig := range []syscall.Signal{syscall.SIGHUP, syscall.SIGTERM} {
		if ign&(1<<(sig-1)) != 0 || cgt&(1<<(sig-1)) == 0 {
			t.Errorf("the client does not take %v (SigIgn %x, SigCgt %x)", sig, ign, cgt)
		}
	}
	if pg := strings.Fields(string(stat[bytes.LastIndexByte(stat, ')')+1:]))[2]; pg != keeper || pg == strconv.Itoa(syscall.Getpgrp()) {
		t.Fatalf("the client's process group is %s; the keeper is %s, the engine's group %d", pg, keeper, syscall.Getpgrp())
	}
}

// The keeper, under dash and under bash as sh: it ignores SIGTERM (a
// service manager's stop) from its first line, while the client it starts
// takes HUP and TERM again and is the keeper's one child, $! (the
// subshell becomes it), so the kill at the life pipe's end reaches it; and
// the keeper goes once the client's stdout has ended.
func TestCopyKeeper(t *testing.T) {
	if _, err := os.Stat("/proc/self/status"); err != nil {
		t.Skip("no /proc")
	}
	for _, sh := range []string{copyShell, "/bin/bash"} {
		t.Run(sh, func(t *testing.T) {
			if _, err := os.Stat(sh); err != nil {
				t.Skip(err)
			}
			inR, inW, _ := os.Pipe()
			outR, outW, _ := os.Pipe()
			lifeR, lifeW, _ := os.Pipe()
			defer func() {
				for _, f := range []*os.File{inW, outR, lifeW} {
					_ = f.Close()
				}
			}()
			cmd := &exec.Cmd{Path: sh, Args: []string{"sh", "-c", copyKeeper, "lem-copy",
				"/bin/sh", "-c", `echo $$; grep '^SigIgn:' /proc/self/status; exec sleep 60`}}
			cmd.Stdin, cmd.Stdout = inR, outW
			cmd.ExtraFiles = []*os.File{inW, outR, lifeR}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			_, _ = inR.Close(), outW.Close()
			_ = lifeR.Close()
			exited := make(chan struct{})
			go func() { _ = cmd.Wait(); close(exited) }()
			br := bufio.NewReader(outR)
			pidLine, _ := br.ReadString('\n')
			ignLine, _ := br.ReadString('\n')
			child := strings.TrimSpace(pidLine)
			mask, err := strconv.ParseUint(strings.TrimSpace(strings.TrimPrefix(ignLine, "SigIgn:")), 16, 64)
			if err != nil {
				t.Fatalf("SigIgn %q: %v", ignLine, err)
			}
			// INT is not asked: a shell without job control starts an asynchronous
			// command with INT and QUIT ignored (POSIX; dash does), which no
			// trap undoes; tmux sets its own INT handler, and the client is in no
			// terminal's group to be sent one.
			for _, sig := range []syscall.Signal{syscall.SIGHUP, syscall.SIGTERM} {
				if mask&(1<<(sig-1)) != 0 {
					t.Errorf("the client ignores %v", sig)
				}
			}
			var children []string
			ents, _ := os.ReadDir("/proc")
			for _, e := range ents {
				b, err := os.ReadFile("/proc/" + e.Name() + "/stat")
				if err != nil {
					continue
				}
				if f := strings.Fields(string(b[bytes.LastIndexByte(b, ')')+1:])); len(f) > 1 && f[1] == strconv.Itoa(cmd.Process.Pid) {
					children = append(children, e.Name())
				}
			}
			if len(children) != 1 || children[0] != child {
				t.Fatalf("the keeper's children %v; the client is %s", children, child)
			}
			_ = cmd.Process.Signal(syscall.SIGTERM)
			time.Sleep(100 * time.Millisecond)
			select {
			case <-exited:
				t.Fatal("the keeper went on SIGTERM")
			default:
			}
			_ = lifeW.Close()
			select {
			case <-exited:
			case <-time.After(3 * time.Second):
				t.Fatal("the keeper did not go after the life pipe ended")
			}
			if _, err := os.Stat("/proc/" + child); err == nil {
				t.Fatal("the client outlived its keeper")
			}
		})
	}
}

// fixedVersion is a Runner that only answers -V.
type fixedVersion string

func (v fixedVersion) Run(context.Context, ...string) (string, error) {
	return "", errors.New("not run")
}
func (v fixedVersion) RunTail(context.Context, int, ...string) ([]byte, bool, error) {
	return nil, false, errors.New("not run")
}
func (v fixedVersion) Version(context.Context) (string, error) { return string(v), nil }

// A watch on a terminal that is gone ends at once, with an error.
func TestWatchCopiesNoSession(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := p.WatchCopies(ctx, newID(), nil, func(string, []byte) {}); err == nil || ctx.Err() != nil {
		t.Fatalf("err %v ctx %v", err, ctx.Err())
	}
}

// countingReader is an endless source that counts the reads it serves.
type countingReader struct{ reads, bytes int }

func (c *countingReader) Read(p []byte) (int, error) {
	c.reads++
	c.bytes += len(p)
	return len(p), nil
}

// The watch's reader holds to its rate, and once its bucket is empty it
// reads in chunks of rateReadMin, never the few bytes that came in since
// its last read: v0.1.5 read about two bytes a microsecond there, a busy
// loop of read syscalls that took a core whenever a pane printed faster
// than the rate (measured: the engine at 148% of a core against 61%).
func TestRateReaderChunksWhenDrained(t *testing.T) {
	const rate, burst = 1 << 20, 64 << 10
	src := &countingReader{}
	rr := &rateReader{r: src, rate: rate, burst: burst}
	br := bufio.NewReaderSize(rr, ctlLineBuf)
	t0 := time.Now()
	for time.Since(t0) < 300*time.Millisecond {
		if _, err := br.ReadSlice('\n'); err != nil && err != bufio.ErrBufferFull {
			t.Fatal(err)
		}
	}
	el := time.Since(t0)
	if max := burst + int(el.Seconds()*rate) + ctlLineBuf; src.bytes > max {
		t.Fatalf("read %d bytes in %v, more than the rate allows (%d)", src.bytes, el, max)
	}
	// burst/32K + rate*el/rateReadMin reads, and a few more.
	if max := burst/(32<<10) + int(el.Seconds()*rate)/rateReadMin + 10; src.reads > max {
		t.Fatalf("%d reads of %d bytes in %v: a drained bucket is read a few bytes at a time (want at most %d reads)", src.reads, src.bytes, el, max)
	}
	t.Logf("%d reads, %d bytes in %v", src.reads, src.bytes, el.Round(time.Millisecond))
}

// BenchmarkCtlReaderTUI: the watch's cost per byte of a pane's output (a
// TUI's redraw, as tmux sends it a control client: %extended-output
// lines, escaped), in bytes of the pane's output.
func BenchmarkCtlReaderTUI(b *testing.B) {
	var raw strings.Builder
	for row := 0; raw.Len() < 64<<10; row++ {
		fmt.Fprintf(&raw, "\x1b[%d;1H", 1+row%40)
		for c := 0; c < 120; c += 8 {
			fmt.Fprintf(&raw, "\x1b[38;5;%dm%s", 16+(row*7+c)%216, "0123456789ABCDEF"[c%8:c%8+8])
		}
	}
	src := raw.String()
	var in strings.Builder
	in.WriteString("%begin 1 1 0\n%end 1 1 0\n%session-changed $1 lem-trm_X\n")
	for i := 0; i < len(src); i += 4096 {
		in.WriteString("%extended-output %1 0 : " + esc(src[i:min(i+4096, len(src))]) + "\n")
	}
	stream := []byte(in.String())
	b.SetBytes(int64(len(src)))
	for b.Loop() {
		cr := newCtlReader("lem-trm_X", func(string, []byte) {}, func(string) error { return nil }, time.Hour)
		if err := cr.run(bytes.NewReader(stream)); !errors.Is(err, io.EOF) {
			b.Fatal(err)
		}
	}
}
