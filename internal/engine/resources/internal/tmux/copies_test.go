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
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
)

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

// copies collects a watch's emits and holds its CopyInput.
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

// watch starts a watch of id; stop ends it and returns its error.
func watch(t *testing.T, p *testProv, id string, got *copies) (stop func() error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- p.WatchCopies(ctx, id, got.started, got.emit) }()
	if !tmuxtest.Eventually(3*time.Second, func() bool { got.mu.Lock(); defer got.mu.Unlock(); return got.in != nil }) {
		t.Fatal("the watch did not start")
	}
	var once sync.Once
	var err error
	stop = func() error {
		once.Do(func() {
			cancel()
			select {
			case err = <-done:
			case <-time.After(5 * time.Second):
				err = errors.New("WatchCopies did not end with its context")
			}
		})
		return err
	}
	t.Cleanup(func() { _ = stop() })
	return stop
}

func printf(t *testing.T, s *tmuxtest.Server, target, text string) {
	t.Helper()
	s.Must(t, "send-keys", "-t", target, "printf '\\033]52;c;%s\\007' "+b64(text), "Enter")
}

// SECURE: the pipe's command is fixed but for the FIFO's path, which may
// hold nothing the shell or tmux would read (tmux expands formats in a
// pipe's command); the open checks and opens in one tmux command (never
// over a pipe there already), the close closes only a pipe that still
// carries the watch's token; no pane's name, title or output goes into
// any of them.
func TestCopyCommands(t *testing.T) {
	const fifo, tok = "/run/user/1000/lem-tmux/lem-copy/0123456789abcdef", "0123456789abcdef"
	if got := copyCommand(fifo); got != "exec cat >"+fifo {
		t.Fatalf("command %q", got)
	}
	wantOpen := []string{"if-shell", "-F", "-t", "%3", "#{?pane_pipe,,1}",
		"pipe-pane -O -t %3 'exec cat >" + fifo + "' ; set-option -p -t %3 @lem-copy " + tok + " ; display-message -p -t %3 '#{@lem-copy}'"}
	if got := copyOpenArgs("%3", fifo, tok); !slices.Equal(got, wantOpen) {
		t.Fatalf("open %q", got)
	}
	wantClose := []string{"if-shell", "-F", "-t", "%3", "#{==:#{@lem-copy}," + tok + "}", "pipe-pane -t %3 ; set-option -p -u -t %3 @lem-copy"}
	if got := copyCloseArgs("%3", tok); !slices.Equal(got, wantClose) {
		t.Fatalf("close %q", got)
	}
	for _, bad := range []string{"/tmp/a b/x", "/tmp/#{pane_title}/x", "/tmp/$(id)/x", "/tmp/a'b/x", "/tmp/a;b/x", "/tmp/a`b/x", "/tmp/a\\b/x", "/tmp/*/x", "relative/x", "/tmp/a\nb"} {
		if copyPathRe.MatchString(bad) {
			t.Errorf("SECURE: path %q accepted", bad)
		}
	}
	for _, tok := range []string{"", "0123", "0123456789ABCDEF", "0123456789abcdef0", "0123456789abcde;", "#{pane_title}xxx"} {
		if copyTokenRe.MatchString(tok) {
			t.Errorf("SECURE: token %q accepted", tok)
		}
	}
	p := New(Config{Runner: fixedVersion("tmux 3.3a"), Bin: "/bin/false", Sock: "/tmp/x/tmux.sock", Supervisor: func() error { return nil }})
	if err := p.WatchCopies(context.Background(), "trm_x;kill-server", nil, func(string, []byte) {}); err == nil {
		t.Fatal("SECURE: a bad terminal ID was accepted")
	}
}

// SECURE: the FIFOs' directory is the engine user's, 0700, and a real
// directory; a socket directory whose path the pipe's command could not
// hold whole, or a directory that is a symlink, is refused (no copies).
func TestCopyDir(t *testing.T) {
	base := t.TempDir()
	p := New(Config{Runner: fixedVersion("tmux 3.3a"), Bin: "/bin/false", Sock: filepath.Join(base, "tmux.sock"), Supervisor: func() error { return nil }})
	if err := os.WriteFile(filepath.Join(base, "stale"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(base, "lem-copy"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(base, "lem-copy", "stale"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	dir, err := p.copyDir()
	if err != nil {
		t.Fatal(err)
	}
	fi, err := os.Lstat(dir)
	if err != nil || !fi.IsDir() || fi.Mode().Perm() != 0o700 || int(fi.Sys().(*syscall.Stat_t).Uid) != os.Getuid() {
		t.Fatalf("SECURE: copy directory %s: %v %v", dir, fi.Mode(), err)
	}
	if ents, _ := os.ReadDir(dir); len(ents) != 0 {
		t.Fatalf("an earlier engine's FIFOs were kept: %v", ents)
	}

	bad := filepath.Join(t.TempDir(), "a b")
	if err := os.Mkdir(bad, 0o700); err != nil {
		t.Fatal(err)
	}
	p = New(Config{Runner: fixedVersion("tmux 3.3a"), Bin: "/bin/false", Sock: filepath.Join(bad, "tmux.sock"), Supervisor: func() error { return nil }})
	if err := p.WatchCopies(context.Background(), newID(), nil, func(string, []byte) {}); !errors.Is(err, provider.ErrCopiesUnsupported) {
		t.Fatalf("SECURE: a socket directory with a space: %v", err)
	}

	link := t.TempDir()
	if err := os.Symlink(t.TempDir(), filepath.Join(link, "lem-copy")); err != nil {
		t.Fatal(err)
	}
	p = New(Config{Runner: fixedVersion("tmux 3.3a"), Bin: "/bin/false", Sock: filepath.Join(link, "tmux.sock"), Supervisor: func() error { return nil }})
	if _, err := p.copyDir(); err == nil {
		t.Fatal("SECURE: a symlinked copy directory was used")
	}
}

// Against the real tmux, with set-clipboard off: a set from the initial
// pane, a split and a later window reaches the watch; a query and another
// session's set do not; tmux keeps no buffer; no control client ever
// attaches; and the pipes are closed, and the FIFOs gone, once the watch
// ends.
func TestWatchCopies(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	a, b := newID(), newID()
	create(t, p, a)
	create(t, p, b)
	var got copies
	stop := watch(t, p, a, &got)
	pa := "=lem-" + a + ":"
	if n := s.Pipes(t, "lem-"+a); n != 1 {
		t.Fatalf("%d pipes at the start, want 1", n)
	}
	printf(t, s, pa, "from the initial pane")
	split := s.Must(t, "split-window", "-t", pa, "-P", "-F", "#{pane_id}")
	win := s.Must(t, "new-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}")
	got.input() // the panes are listed again: the split and the window are piped
	time.Sleep(copyRefresh + 200*time.Millisecond)
	printf(t, s, split, "from a split")
	printf(t, s, win, "from a window not shown")
	s.Must(t, "send-keys", "-t", pa, "printf '\\033]52;c;?\\007'", "Enter")
	printf(t, s, "=lem-"+b+":", "from another terminal")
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
	if n := s.ControlClients(t, "lem-"+a); n != 0 {
		t.Fatalf("SECURE: %d control clients", n)
	}
	if err := stop(); !errors.Is(err, context.Canceled) {
		t.Fatalf("WatchCopies: %v", err)
	}
	if n := s.Pipes(t, "lem-"+a); n != 0 {
		t.Fatalf("%d pipes outlived the watch", n)
	}
	if ents, _ := os.ReadDir(filepath.Join(filepath.Dir(s.Sock), "lem-copy")); len(ents) != 0 {
		t.Fatalf("FIFOs outlived the watch: %v", ents)
	}
	if out := s.Must(t, "show-options", "-p", "-t", pa); strings.Contains(out, copyMarker) {
		t.Fatalf("the token outlived the watch: %q", out)
	}
}

// SECURE: the watch reads the panes only for its window after an input
// (and from its start): once that has passed, the pipes are closed, and a
// set printed then reaches nothing, not even once the window opens again.
// An input opens them before it returns, so a set the program writes on
// it is read.
func TestWatchCopiesGate(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	const window = 600 * time.Millisecond
	p.cfg.CopyInputWindow = window
	a := newID()
	create(t, p, a)
	var got copies
	watch(t, p, a, &got)
	pa := "=lem-" + a + ":"
	printf(t, s, pa, "at the start")
	if !tmuxtest.Eventually(3*time.Second, func() bool { return got.has(b64("at the start")) }) {
		t.Fatal("a set within the window from the start was not read")
	}
	time.Sleep(window + 300*time.Millisecond)
	if n := s.Pipes(t, "lem-"+a); n != 0 {
		t.Fatalf("SECURE: %d pipes open with no input for longer than the window", n)
	}
	printf(t, s, pa, "with no input")
	time.Sleep(500 * time.Millisecond)
	if got.has(b64("with no input")) {
		t.Fatal("SECURE: the pane was read with no input for longer than the window")
	}
	for i := range 5 {
		t0 := time.Now()
		got.input()
		if d := time.Since(t0); d > copyOpenWait+50*time.Millisecond {
			t.Fatalf("Input took %v", d)
		}
		want := fmt.Sprintf("on input %d", i)
		printf(t, s, pa, want)
		if !tmuxtest.Eventually(3*time.Second, func() bool { return got.has(b64(want)) }) {
			t.Fatalf("the set written on input %d was not read", i)
		}
		time.Sleep(window + 300*time.Millisecond)
	}
	if got.has(b64("with no input")) {
		t.Fatal("SECURE: a set printed while the window was closed was read once it opened")
	}
}

// SECURE: a pane the user pipes keeps the user's pipe: the watch never
// replaces it, never closes it (not at the window's end, not at the
// watch's), and reads no copy from that pane; the other panes are read.
// A pipe the user puts over the watch's own, the watch's close leaves be.
func TestWatchCopiesUserPipe(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	const window = 600 * time.Millisecond
	p.cfg.CopyInputWindow = window
	a := newID()
	create(t, p, a)
	pa := "=lem-" + a + ":"
	first := s.Must(t, "display-message", "-p", "-t", pa, "#{pane_id}")
	split := s.Must(t, "split-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}")
	out := filepath.Join(t.TempDir(), "user.out")
	s.Must(t, "pipe-pane", "-O", "-t", first, "cat >>"+out)
	userSees := func(marker string) bool {
		return tmuxtest.Eventually(3*time.Second, func() bool { b, _ := os.ReadFile(out); return strings.Contains(string(b), marker) })
	}
	var got copies
	stop := watch(t, p, a, &got)
	printf(t, s, first, "from the user's piped pane")
	printf(t, s, split, "from the split")
	if !tmuxtest.Eventually(3*time.Second, func() bool { return got.has(b64("from the split")) }) {
		t.Fatal("the unpiped pane was not read")
	}
	if !userSees(b64("from the user's piped pane")) {
		t.Fatal("SECURE: the user's pipe was replaced")
	}
	time.Sleep(window + 300*time.Millisecond)
	s.Must(t, "send-keys", "-t", first, "echo after-the-window", "Enter")
	if !userSees("after-the-window") {
		t.Fatal("SECURE: the window's end closed the user's pipe")
	}
	// The user pipes the split over the watch's own pipe.
	got.input()
	out2 := filepath.Join(t.TempDir(), "user2.out")
	s.Must(t, "pipe-pane", "-O", "-t", split, "cat >>"+out2)
	time.Sleep(window + 300*time.Millisecond)
	s.Must(t, "send-keys", "-t", split, "echo split-after", "Enter")
	if !tmuxtest.Eventually(3*time.Second, func() bool { b, _ := os.ReadFile(out2); return strings.Contains(string(b), "split-after") }) {
		t.Fatal("SECURE: the watch closed a pipe the user put over its own")
	}
	_ = stop()
	s.Must(t, "send-keys", "-t", first, "echo after-the-watch", "Enter")
	if !userSees("after-the-watch") {
		t.Fatal("SECURE: the watch's end closed the user's pipe")
	}
	if got.has(b64("from the user's piped pane")) {
		t.Fatal("a copy was read from a pane the user pipes")
	}
}

// An earlier engine's pipe (its token on the pane: the engine died with
// its window open) is closed by the next watch, which opens its own.
func TestWatchCopiesClosesOrphans(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	a := newID()
	create(t, p, a)
	pa := "=lem-" + a + ":"
	pane := s.Must(t, "display-message", "-p", "-t", pa, "#{pane_id}")
	orphan := filepath.Join(t.TempDir(), "orphan.out")
	s.Must(t, "pipe-pane", "-O", "-t", pane, "cat >>"+orphan)
	s.Must(t, "set-option", "-p", "-t", pane, copyMarker, "fedcba9876543210")
	var got copies
	watch(t, p, a, &got)
	printf(t, s, pa, "past the orphan")
	if !tmuxtest.Eventually(3*time.Second, func() bool { return got.has(b64("past the orphan")) }) {
		t.Fatal("the orphan's pane was not read")
	}
	if b, _ := os.ReadFile(orphan); strings.Contains(string(b), b64("past the orphan")) {
		t.Fatal("the orphan pipe was left open")
	}
}

// Program copy is gated on tmux 3.2 and later, the versions measured
// (3.2a to 3.8).
func TestCopiesVersion(t *testing.T) {
	for v, want := range map[string]bool{
		"tmux 3.1c": false, "tmux 2.9a": false, "tmux 3.2": true, "tmux 3.2a": true,
		"tmux 3.3a": true, "tmux 3.5a": true, "tmux 3.8": true, "tmux 4.0": true, "tmux next-3.9": true, "tmux master": true,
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
