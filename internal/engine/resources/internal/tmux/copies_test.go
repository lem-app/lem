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
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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

// watch starts a watch of id, and gives it an input (as the engine does
// when an attachment's arrival starts it); stop ends it and returns its
// error.
func watch(t *testing.T, p *testProv, id string, got *copies) (stop func() error) {
	t.Helper()
	stop = watchNoInput(t, p, id, got)
	got.input()
	return stop
}

// watchNoInput starts a watch of id and gives it no input.
func watchNoInput(t *testing.T, p *testProv, id string, got *copies) (stop func() error) {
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
			case <-time.After(10 * time.Second):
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

// panePipe is pane's pipe-pane flag and the engine's token on it.
func panePipe(t *testing.T, s *tmuxtest.Server, pane string) (bool, string) {
	t.Helper()
	f := strings.Fields(s.Must(t, "display-message", "-p", "-t", pane, "#{pane_pipe} #{@lem-copy}"))
	if len(f) == 0 {
		t.Fatalf("pane %s: no flags", pane)
	}
	tok := ""
	if len(f) > 1 {
		tok = f[1]
	}
	return f[0] == "1", tok
}

// SECURE: the pipe's command is fixed but for the FIFO's path, which may
// hold nothing the shell or tmux would read (tmux expands formats in a
// pipe's command); it writes only to a FIFO and never waits for a reader;
// the open checks and opens in one tmux command (never over a pipe there
// already), the close closes only a pipe that still carries the watch's
// token; no pane's name, title or output goes into any of them.
func TestCopyCommands(t *testing.T) {
	const fifo, tok = "/run/user/1000/lem/copy/0123456789abcdef", "0123456789abcdef"
	if got, want := copyCommand(fifo), "[ -p "+fifo+" ] && exec 3<>"+fifo+" >"+fifo+" && exec 3<&- && exec cat"; got != want {
		t.Fatalf("command %q", got)
	}
	wantOpen := []string{"if-shell", "-F", "-t", "%3", "#{?pane_pipe,,1}",
		"pipe-pane -O -t %3 '[ -p " + fifo + " ] && exec 3<>" + fifo + " >" + fifo + " && exec 3<&- && exec cat' ; set-option -p -t %3 @lem-copy " + tok + " ; display-message -p -t %3 '#{@lem-copy}'"}
	if got := copyOpenArgs("%3", fifo, tok); !slices.Equal(got, wantOpen) {
		t.Fatalf("open %q", got)
	}
	wantClose := []string{"if-shell", "-F", "-t", "%3", "#{==:#{@lem-copy}," + tok + "}", "pipe-pane -t %3 ; set-option -p -u -t %3 @lem-copy"}
	if got := copyCloseArgs("%3", tok); !slices.Equal(got, wantClose) {
		t.Fatalf("close %q", got)
	}
	wantStale := []string{"if-shell", "-F", "-t", "%3", "#{?pane_pipe,0,#{==:#{@lem-copy}," + tok + "}}", "set-option -p -u -t %3 @lem-copy"}
	if got := copyStaleArgs("%3", tok); !slices.Equal(got, wantStale) {
		t.Fatalf("stale %q", got)
	}
	for _, bad := range []string{"/tmp/a b/x", "/tmp/#{pane_title}/x", "/tmp/$(id)/x", "/tmp/a'b/x", "/tmp/a;b/x", "/tmp/a`b/x", "/tmp/a\\b/x", "/tmp/*/x", "relative/x", "/tmp/a\nb", "/tmp/a]b/x", "/tmp/a&b/x", "/tmp/a>b/x"} {
		if copyPathRe.MatchString(bad) {
			t.Errorf("SECURE: path %q accepted", bad)
		}
	}
	for _, tok := range []string{"", "0123", "0123456789ABCDEF", "0123456789abcdef0", "0123456789abcde;", "#{pane_title}xxx"} {
		if copyTokenRe.MatchString(tok) || copyToken(tok) != "" {
			t.Errorf("SECURE: token %q accepted", tok)
		}
	}
	p := New(Config{Runner: fixedVersion("tmux 3.3a"), Bin: "/bin/false", Sock: "/tmp/x/tmux.sock", CopyDir: "/tmp/x/run/copy", Supervisor: func() error { return nil }})
	if err := p.WatchCopies(context.Background(), "trm_x;kill-server", nil, func(string, []byte) {}); err == nil {
		t.Fatal("SECURE: a bad terminal ID was accepted")
	}
}

// SECURE: the pipe's command, run by the shell as tmux runs it (sh -c,
// the pane's output on its stdin), never waits for a FIFO's reader: with
// no reader (the engine dead between its open and the shell's), it is
// gone at its first write, so tmux never holds a pane's output for a
// writer that waits; with the engine's read end there, the bytes reach
// it, and its end is EOF; and with the FIFO gone (removed before tmux ran
// a late open), it writes nothing and makes no file. No tmux is needed:
// this runs on the macOS runner too (the FIFO's read-write open is the
// platform's).
func TestSECURECopyCommandNeverWaits(t *testing.T) {
	// tmux runs it with /bin/sh; every other shell there is tried too
	// (macOS's /bin/sh is bash 3.2, Debian's dash).
	seen := map[string]bool{}
	for _, sh := range []string{"/bin/sh", "/bin/bash", "/bin/dash", "/bin/zsh", "/bin/ksh", "/bin/busybox"} {
		real, err := filepath.EvalSymlinks(sh)
		if err != nil || seen[real] {
			continue
		}
		seen[real] = true
		t.Run(filepath.Base(sh), func(t *testing.T) { copyCommandNeverWaits(t, sh) })
	}
}

func copyCommandNeverWaits(t *testing.T, sh string) {
	dir := t.TempDir()
	helper := func(fifo string) (*exec.Cmd, io.WriteCloser) {
		t.Helper()
		args := []string{"-c", copyCommand(fifo)}
		if filepath.Base(sh) == "busybox" {
			args = append([]string{"sh"}, args...)
		}
		cmd := exec.Command(sh, args...)
		in, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		return cmd, in
	}
	exited := func(cmd *exec.Cmd, d time.Duration) bool {
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		select {
		case <-done:
			return true
		case <-time.After(d):
			// Where it waits, for the failure's message.
			ps, _ := exec.Command("ps", "-A", "-o", "pid,ppid,stat,wchan,command").Output()
			for _, l := range strings.Split(string(ps), "\n") {
				if strings.Contains(l, dir) || strings.Contains(l, fmt.Sprint(cmd.Process.Pid)) {
					t.Log(l)
				}
			}
			if out, err := exec.Command("lsof", "-p", fmt.Sprint(cmd.Process.Pid)).CombinedOutput(); err == nil {
				t.Log(string(out))
			}
			_ = cmd.Process.Kill()
			<-done
			return false
		}
	}
	// No reader: gone at the first write.
	nobody := filepath.Join(dir, "nobody")
	if err := syscall.Mkfifo(nobody, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd, in := helper(nobody)
	time.Sleep(200 * time.Millisecond)
	_, _ = in.Write([]byte("pane output\n"))
	if !exited(cmd, 3*time.Second) {
		t.Fatal("SECURE: with no reader, the pipe's command waits (tmux would hold the pane's output without bound)")
	}
	_ = in.Close()
	// The engine's read end, held before the command runs (as openPipe).
	fifo := filepath.Join(dir, "engine")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	hold, err := syscall.Open(fifo, syscall.O_RDONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	opened := make(chan *os.File, 1)
	go func() {
		f, err := os.OpenFile(fifo, os.O_RDONLY, 0)
		if err != nil {
			opened <- nil
			return
		}
		opened <- f
	}()
	cmd, in = helper(fifo)
	var f *os.File
	select {
	case f = <-opened:
	case <-time.After(3 * time.Second):
		t.Fatal("the reader's open never returned")
	}
	_ = syscall.Close(hold)
	if f == nil {
		t.Fatal("the reader's open failed")
	}
	if _, err := in.Write([]byte("hello through the pipe\n")); err != nil {
		t.Fatal(err)
	}
	_ = in.Close()
	got, _ := io.ReadAll(f)
	_ = f.Close()
	if string(got) != "hello through the pipe\n" {
		t.Fatalf("the reader got %q", got)
	}
	if !exited(cmd, 3*time.Second) {
		t.Fatal("the pipe's command did not end with its input")
	}
	// The FIFO gone: nothing written, no file made.
	gone := filepath.Join(dir, "gone")
	cmd, in = helper(gone)
	_, _ = in.Write([]byte("pane output\n"))
	_ = in.Close()
	if !exited(cmd, 3*time.Second) {
		t.Fatal("with no FIFO, the pipe's command waits")
	}
	if _, err := os.Lstat(gone); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("SECURE: with no FIFO, the pipe's command made %s (%v)", gone, err)
	}
}

// SECURE: the FIFOs' directory is the engine's runtime directory's copy/,
// both made where missing; each must be a real directory of the engine's
// user (the FIFOs' own 0700 exactly, its parent writable by no one else),
// or the watch is refused; a path the pipe's command could not hold whole
// carries no copies at all. The first watch that passes empties it.
func TestCopyDir(t *testing.T) {
	base := filepath.Join(t.TempDir(), "run")
	dir := filepath.Join(base, "copy")
	p := New(Config{Runner: fixedVersion("tmux 3.3a"), Bin: "/bin/false", Sock: "/tmp/x/tmux.sock", CopyDir: dir, Supervisor: func() error { return nil }})
	got, err := p.copyDir()
	if err != nil || got != dir {
		t.Fatalf("copyDir %q %v", got, err)
	}
	for _, d := range []string{base, dir} {
		fi, err := os.Lstat(d)
		if err != nil || !fi.IsDir() || fi.Mode().Perm() != 0o700 || int(fi.Sys().(*syscall.Stat_t).Uid) != os.Geteuid() {
			t.Fatalf("SECURE: %s: %v %v", d, fi, err)
		}
	}
	// What an earlier engine left is emptied by the first watch of this
	// one, and never again (another watch's FIFOs are there then).
	for _, p2 := range []*Provider{New(p.cfg), p} {
		if err := os.WriteFile(filepath.Join(dir, "stale"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := p2.copyDir(); err != nil {
			t.Fatal(err)
		}
		_, err := os.Lstat(filepath.Join(dir, "stale"))
		if first := p2 != p; first != errors.Is(err, os.ErrNotExist) {
			t.Fatalf("first watch of a provider %v: stale left %v", first, err == nil)
		}
	}
	refused := func(why string, setup func(base, dir string)) {
		t.Helper()
		base := filepath.Join(t.TempDir(), "run")
		dir := filepath.Join(base, "copy")
		setup(base, dir)
		p := New(Config{Runner: fixedVersion("tmux 3.3a"), Bin: "/bin/false", Sock: "/tmp/x/tmux.sock", CopyDir: dir, Supervisor: func() error { return nil }})
		if _, err := p.copyDir(); err == nil {
			t.Fatalf("SECURE: %s: used", why)
		}
	}
	mkdir := func(d string, mode os.FileMode) {
		t.Helper()
		if err := os.Mkdir(d, mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(d, mode); err != nil {
			t.Fatal(err)
		}
	}
	refused("the FIFOs' directory open to others", func(base, dir string) { mkdir(base, 0o700); mkdir(dir, 0o755) })
	refused("the FIFOs' directory a symlink", func(base, dir string) {
		mkdir(base, 0o700)
		if err := os.Symlink(t.TempDir(), dir); err != nil {
			t.Fatal(err)
		}
	})
	refused("the runtime directory writable by others", func(base, dir string) { mkdir(base, 0o777) })
	refused("the runtime directory a symlink", func(base, dir string) {
		if err := os.Symlink(t.TempDir(), base); err != nil {
			t.Fatal(err)
		}
	})
	refused("the runtime directory a file", func(base, dir string) {
		if err := os.WriteFile(base, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	})
	for _, bad := range []string{filepath.Join(t.TempDir(), "a b", "copy"), "", "relative/copy"} {
		p := New(Config{Runner: fixedVersion("tmux 3.3a"), Bin: "/bin/false", Sock: "/tmp/x/tmux.sock", CopyDir: bad, Supervisor: func() error { return nil }})
		if bad == "" {
			p.cfg.CopyDir = ""
		}
		if err := p.WatchCopies(context.Background(), newID(), nil, func(string, []byte) {}); !errors.Is(err, provider.ErrCopiesUnsupported) {
			t.Fatalf("SECURE: copy directory %q: %v", bad, err)
		}
	}
}

// The FIFOs' directory is made again whenever it is gone: removed
// between two watches (systemd removes a unit's runtime directory when it
// stops) or under a running one (whose next open then fails, so the
// engine starts another), and a watch that failed on it (here: a file
// where the directory goes) is not remembered: once it is right again,
// copies come.
func TestCopyDirRecovers(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	const window = 600 * time.Millisecond
	p.cfg.CopyInputWindow = window
	a := newID()
	create(t, p, a)
	pa := "=lem-" + a + ":"
	base := filepath.Dir(s.CopyDir())
	works := func(round string) {
		t.Helper()
		var got copies
		stop := watch(t, p, a, &got)
		printf(t, s, pa, round)
		if !tmuxtest.Eventually(3*time.Second, func() bool { return got.has(b64(round)) }) {
			t.Fatalf("%s: no copy", round)
		}
		if err := stop(); !errors.Is(err, context.Canceled) {
			t.Fatalf("%s: %v", round, err)
		}
	}
	works("first")
	if err := os.RemoveAll(base); err != nil {
		t.Fatal(err)
	}
	works("after the directory was removed between watches")
	// Removed under a running watch: its next open fails, and it ends.
	var got copies
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- p.WatchCopies(ctx, a, got.started, got.emit) }()
	if !tmuxtest.Eventually(3*time.Second, func() bool { got.mu.Lock(); defer got.mu.Unlock(); return got.in != nil }) {
		t.Fatal("the watch did not start")
	}
	if err := os.RemoveAll(base); err != nil {
		t.Fatal(err)
	}
	got.input()
	select {
	case err := <-done:
		if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, provider.ErrCopiesUnsupported) {
			t.Fatalf("the watch whose directory went ended with %v, want an error to start again on", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a watch whose directory went did not end")
	}
	works("after the directory was removed under a watch")
	// A failure is not kept.
	if err := os.RemoveAll(base); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(base, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := p.WatchCopies(context.Background(), a, nil, func(string, []byte) {}); err == nil || errors.Is(err, provider.ErrCopiesUnsupported) {
		t.Fatalf("a file for the runtime directory: %v", err)
	}
	if err := os.Remove(base); err != nil {
		t.Fatal(err)
	}
	works("after a failure")
}

// Against the real tmux, with set-clipboard off: a set from the initial
// pane and from a split reaches the watch; one from a window not shown,
// a query, and another session's set do not; tmux keeps no buffer; no
// control client ever attaches; and the pipes are closed, and the FIFOs
// and tokens gone, once the watch ends.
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
	got.input() // the panes are listed again: the split is piped
	time.Sleep(copyRefresh + 200*time.Millisecond)
	printf(t, s, split, "from a split")
	printf(t, s, win, "from a window not shown")
	s.Must(t, "send-keys", "-t", pa, "printf '\\033]52;c;?\\007'", "Enter")
	printf(t, s, "=lem-"+b+":", "from another terminal")
	for _, want := range []string{"from the initial pane", "from a split"} {
		if !tmuxtest.Eventually(5*time.Second, func() bool { return got.has(b64(want)) }) {
			t.Fatalf("%q not seen; got %q", want, got.list())
		}
	}
	if pn := got.pane(b64("from a split")); pn != split {
		t.Fatalf("the split's copy named pane %q, want %q", pn, split)
	}
	time.Sleep(300 * time.Millisecond)
	for _, c := range got.list() {
		if c == "?" || c == b64("from another terminal") || c == b64("from a window not shown") {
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
	if ents, _ := os.ReadDir(s.CopyDir()); len(ents) != 0 {
		t.Fatalf("FIFOs outlived the watch: %v", ents)
	}
	if n := p.copyLiveCount(); n != 0 {
		t.Fatalf("%d tokens outlived the watch", n)
	}
	if out := s.Must(t, "show-options", "-p", "-t", pa); strings.Contains(out, copyMarker) {
		t.Fatalf("the token outlived the watch: %q", out)
	}
}

// SECURE: the watch reads the panes only for its window after an input:
// not from its start without one (a watch started again, after a typist
// left or after it failed, waits for the user); once the window has
// passed, the pipes are closed, and a set printed then reaches nothing,
// not even once the window opens again. An input opens them before it
// returns, so a set the program writes on it is read.
func TestWatchCopiesGate(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	const window = 600 * time.Millisecond
	p.cfg.CopyInputWindow = window
	a := newID()
	create(t, p, a)
	var got copies
	watchNoInput(t, p, a, &got)
	pa := "=lem-" + a + ":"
	printf(t, s, pa, "before any input")
	time.Sleep(500 * time.Millisecond)
	if n := s.Pipes(t, "lem-"+a); n != 0 || got.has(b64("before any input")) {
		t.Fatalf("SECURE: a watch with no input read the panes (%d pipes)", n)
	}
	got.input()
	printf(t, s, pa, "at the start")
	if !tmuxtest.Eventually(3*time.Second, func() bool { return got.has(b64("at the start")) }) {
		t.Fatal("a set within the window from an input was not read")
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
	if got.has(b64("with no input")) || got.has(b64("before any input")) {
		t.Fatal("SECURE: a set printed while the window was closed was read once it opened")
	}
}

// failingClose is a Runner on which the watch's close never happens (a
// tmux command client that hangs, or a server that runs it late): the
// close fails, and tmux keeps the pipe.
type failingClose struct {
	Runner
	mu     sync.Mutex
	fails  int
	passes bool // the closes run again
}

func (r *failingClose) Run(ctx context.Context, args ...string) (string, error) {
	if len(args) == 6 && args[0] == "if-shell" && strings.HasPrefix(args[5], "pipe-pane -t ") {
		r.mu.Lock()
		passes := r.passes
		if !passes {
			r.fails++
		}
		r.mu.Unlock()
		if !passes {
			return "", errors.New("tmux if-shell: timed out")
		}
	}
	return r.Runner.Run(ctx, args...)
}

func (r *failingClose) pass(on bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.passes = on
}

// SECURE: the gate holds at the engine, whatever tmux does with a close:
// with every close failing, the pipe stays open in tmux past the window,
// yet a set printed then reaches nothing; the engine ends the pipe's
// reader itself (its cat then dies at the pane's next output, and tmux
// closes the pipe), and the watch's end leaves no reader, FIFO or token.
func TestWatchCopiesCloseFails(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	fc := &failingClose{Runner: p.cfg.Runner}
	p.cfg.Runner = fc
	const window = 600 * time.Millisecond
	p.cfg.CopyInputWindow = window
	a := newID()
	create(t, p, a)
	pa := "=lem-" + a + ":"
	var got copies
	stop := watch(t, p, a, &got)
	printf(t, s, pa, "in the window")
	if !tmuxtest.Eventually(3*time.Second, func() bool { return got.has(b64("in the window")) }) {
		t.Fatal("no copy in the window")
	}
	time.Sleep(window + 100*time.Millisecond)
	if n := s.Pipes(t, "lem-"+a); n != 1 {
		t.Fatalf("%d pipes: the close was to fail", n)
	}
	printf(t, s, pa, "after the window, the pipe still open")
	time.Sleep(time.Second)
	if got.has(b64("after the window, the pipe still open")) {
		t.Fatal("SECURE: a copy was handed on after the window, from a pipe whose close failed")
	}
	// The reader was ended: the cat dies at the pane's next output.
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		s.Must(t, "send-keys", "-t", pa, "echo x", "Enter")
		return s.Pipes(t, "lem-"+a) == 0
	}) {
		t.Fatal("a pipe whose close failed outlived its reader")
	}
	// The window again, every close failing; then the watch ends.
	got.input()
	if !tmuxtest.Eventually(3*time.Second, func() bool { return s.Pipes(t, "lem-"+a) == 1 }) {
		t.Fatal("no pipe on the next input")
	}
	t0 := time.Now()
	if err := stop(); !errors.Is(err, context.Canceled) {
		t.Fatalf("WatchCopies: %v", err)
	}
	if d := time.Since(t0); d > 2*copyEndWait+2*copyCmdWait {
		t.Fatalf("the watch took %v to end", d)
	}
	if n := p.copyLiveCount(); n != 0 {
		t.Fatalf("SECURE: %d readers outlived the watch", n)
	}
	if ents, _ := os.ReadDir(s.CopyDir()); len(ents) != 0 {
		t.Fatalf("FIFOs outlived the watch: %v", ents)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		s.Must(t, "send-keys", "-t", pa, "echo y", "Enter")
		return s.Pipes(t, "lem-"+a) == 0
	}) {
		t.Fatal("a pipe outlived the watch")
	}
	fc.mu.Lock()
	defer fc.mu.Unlock()
	if fc.fails == 0 {
		t.Fatal("no close was tried")
	}
}

// SECURE: a pane the user pipes keeps the user's pipe: the watch never
// replaces it, never closes it (not at the window's end, not at the
// watch's), and reads no copy from that pane; the other panes are read.
// A pipe the user puts over the watch's own, the watch's close leaves be,
// and its token comes off the pane at once, so the engine's sweep never
// takes the user's pipe for an earlier engine's.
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
	userSees := func(file, marker string) bool {
		return tmuxtest.Eventually(3*time.Second, func() bool { b, _ := os.ReadFile(file); return strings.Contains(string(b), marker) })
	}
	var got copies
	stop := watch(t, p, a, &got)
	printf(t, s, first, "from the user's piped pane")
	printf(t, s, split, "from the split")
	if !tmuxtest.Eventually(3*time.Second, func() bool { return got.has(b64("from the split")) }) {
		t.Fatal("the unpiped pane was not read")
	}
	if !userSees(out, b64("from the user's piped pane")) {
		t.Fatal("SECURE: the user's pipe was replaced")
	}
	time.Sleep(window + 300*time.Millisecond)
	s.Must(t, "send-keys", "-t", first, "echo after-the-window", "Enter")
	if !userSees(out, "after-the-window") {
		t.Fatal("SECURE: the window's end closed the user's pipe")
	}
	// The user pipes the split over the watch's own pipe.
	got.input()
	if !tmuxtest.Eventually(3*time.Second, func() bool { pipe, tok := panePipe(t, s, split); return pipe && tok != "" }) {
		t.Fatal("no engine pipe on the split")
	}
	out2 := filepath.Join(t.TempDir(), "user2.out")
	s.Must(t, "pipe-pane", "-O", "-t", split, "cat >>"+out2)
	if !tmuxtest.Eventually(3*time.Second, func() bool { _, tok := panePipe(t, s, split); return tok == "" }) {
		t.Fatal("SECURE: the engine's token stayed on a pane the user piped over it")
	}
	time.Sleep(window + 300*time.Millisecond)
	if _, _, err := p.Observe(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	s.Must(t, "send-keys", "-t", split, "echo split-after", "Enter")
	if !userSees(out2, "split-after") {
		t.Fatal("SECURE: the engine closed a pipe the user put over its own")
	}
	_ = stop()
	if _, _, err := p.Observe(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	s.Must(t, "send-keys", "-t", first, "echo after-the-watch", "Enter")
	if !userSees(out, "after-the-watch") {
		t.Fatal("SECURE: the watch's end closed the user's pipe")
	}
	s.Must(t, "send-keys", "-t", split, "echo split-after-the-watch", "Enter")
	if !userSees(out2, "split-after-the-watch") {
		t.Fatal("SECURE: the engine closed a pipe the user put over its own, after the watch")
	}
	if got.has(b64("from the user's piped pane")) {
		t.Fatal("a copy was read from a pane the user pipes")
	}
}

// SECURE: the open is guarded in tmux itself, in one command with the
// check: on a pane that has a pipe by then (the user's, opened between the
// engine's list and its open), it opens nothing, marks nothing and prints
// nothing, and the user's pipe goes on.
func TestCopyOpenGuard(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	a := newID()
	create(t, p, a)
	pane := s.Must(t, "display-message", "-p", "-t", "=lem-"+a+":", "#{pane_id}")
	out := filepath.Join(t.TempDir(), "user.out")
	s.Must(t, "pipe-pane", "-O", "-t", pane, "cat >>"+out)
	const tok = "0123456789abcdef"
	fifo := filepath.Join(t.TempDir(), tok)
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := p.cfg.Runner.Run(context.Background(), copyOpenArgs(pane, fifo, tok)...)
	if err != nil || strings.TrimSpace(got) != "" {
		t.Fatalf("SECURE: the open over a user's pipe printed %q (%v)", got, err)
	}
	if pipe, mark := panePipe(t, s, pane); !pipe || mark != "" {
		t.Fatalf("SECURE: the open over a user's pipe: pipe %v, token %q", pipe, mark)
	}
	s.Must(t, "send-keys", "-t", pane, "echo still-the-users", "Enter")
	if !tmuxtest.Eventually(3*time.Second, func() bool { b, _ := os.ReadFile(out); return strings.Contains(string(b), "still-the-users") }) {
		t.Fatal("SECURE: the open replaced the user's pipe")
	}
}

// A user's own `pipe-pane -o` in a pane the engine pipes closes the
// engine's pipe (that is what -o does with a pipe there): the engine then
// leaves the pane be, inputs and all, so the user's second `pipe-pane -o`
// opens theirs, which the engine never touches.
func TestWatchCopiesUserToggle(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	a := newID()
	create(t, p, a)
	pa := "=lem-" + a + ":"
	pane := s.Must(t, "display-message", "-p", "-t", pa, "#{pane_id}")
	var got copies
	watch(t, p, a, &got)
	if pipe, tok := panePipe(t, s, pane); !pipe || tok == "" {
		t.Fatal("no engine pipe")
	}
	out := filepath.Join(t.TempDir(), "user.out")
	s.Must(t, "pipe-pane", "-o", "-O", "-t", pane, "cat >>"+out)
	if !tmuxtest.Eventually(3*time.Second, func() bool { pipe, tok := panePipe(t, s, pane); return !pipe && tok == "" }) {
		t.Fatal("-o did not close the engine's pipe, or its token stayed")
	}
	for range 3 { // the user types: the panes are listed again
		got.input()
		time.Sleep(copyRefresh + 150*time.Millisecond)
	}
	if pipe, _ := panePipe(t, s, pane); pipe {
		t.Fatal("the engine piped again a pane where the user had just closed its pipe")
	}
	s.Must(t, "pipe-pane", "-o", "-O", "-t", pane, "cat >>"+out)
	got.input()
	time.Sleep(copyRefresh + 150*time.Millisecond)
	s.Must(t, "send-keys", "-t", pane, "echo the-users-pipe", "Enter")
	if !tmuxtest.Eventually(3*time.Second, func() bool { b, _ := os.ReadFile(out); return strings.Contains(string(b), "the-users-pipe") }) {
		t.Fatal("the user's second pipe-pane -o did not open theirs")
	}
}

// An earlier engine's pipe (its token on the pane, held by no live watch
// of this engine: the engine died with its window open) is closed by the
// next watch, which opens its own; and by the engine's sweep at every
// Observe, watch or none. A token on a pane with no pipe is taken off.
// What the FIFO directory holds that no live watch does is removed.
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
	stop := watch(t, p, a, &got)
	printf(t, s, pa, "past the orphan")
	if !tmuxtest.Eventually(3*time.Second, func() bool { return got.has(b64("past the orphan")) }) {
		t.Fatal("the orphan's pane was not read")
	}
	if b, _ := os.ReadFile(orphan); strings.Contains(string(b), b64("past the orphan")) {
		t.Fatal("the orphan pipe was left open")
	}
	_ = stop()
	// The sweep: an orphan pipe, a stale token on a pane with no pipe, and
	// a stale FIFO.
	split := s.Must(t, "split-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}")
	s.Must(t, "pipe-pane", "-O", "-t", pane, "cat >>"+orphan)
	s.Must(t, "set-option", "-p", "-t", pane, copyMarker, "fedcba9876543210")
	s.Must(t, "set-option", "-p", "-t", split, copyMarker, "0123456789abcdef")
	if err := os.WriteFile(filepath.Join(s.CopyDir(), "0123456789abcdef"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := p.Observe(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if pipe, tok := panePipe(t, s, pane); pipe || tok != "" {
		t.Fatalf("SECURE: the sweep left an earlier engine's pipe (%v %q)", pipe, tok)
	}
	if _, tok := panePipe(t, s, split); tok != "" {
		t.Fatal("the sweep left a stale token")
	}
	if ents, _ := os.ReadDir(s.CopyDir()); len(ents) != 0 {
		t.Fatalf("the sweep left %v", ents)
	}
}

// Two terminals whose sessions show the same window (link-window): each
// watch leaves the other's pipe be (its token is a live watch's of this
// engine, not an earlier engine's), so the one that piped the pane goes
// on reading it.
func TestWatchCopiesLinkedWindow(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	a, b := newID(), newID()
	create(t, p, a)
	create(t, p, b)
	pa := "=lem-" + a + ":"
	pane := s.Must(t, "display-message", "-p", "-t", pa, "#{pane_id}")
	win := s.Must(t, "display-message", "-p", "-t", pa, "#{window_id}")
	s.Must(t, "link-window", "-s", win, "-t", "=lem-"+b+":7")
	s.Must(t, "select-window", "-t", "=lem-"+b+":7")
	var ga, gb copies
	watch(t, p, a, &ga)
	_, tok := panePipe(t, s, pane)
	if tok == "" {
		t.Fatal("no engine pipe on the linked pane")
	}
	watch(t, p, b, &gb)
	for range 3 {
		ga.input()
		gb.input()
		time.Sleep(copyRefresh + 150*time.Millisecond)
	}
	if _, now := panePipe(t, s, pane); now != tok {
		t.Fatalf("the other watch replaced the pipe (%q, was %q)", now, tok)
	}
	printf(t, s, pane, "in the linked window")
	if !tmuxtest.Eventually(3*time.Second, func() bool { return ga.has(b64("in the linked window")) }) {
		t.Fatal("the watch that piped the linked pane did not read it")
	}
}

// SECURE: only the panes of the window the session shows are piped: a
// pane in another window never gets one (with many windows, no pane of the
// one shown waits behind them), and a copy printed there is not read. A
// window chosen (an input: the panes are listed again) is piped, and the
// one left is not.
func TestWatchCopiesHiddenWindow(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	a := newID()
	create(t, p, a)
	pa := "=lem-" + a + ":"
	first := s.Must(t, "display-message", "-p", "-t", pa, "#{pane_id}")
	var hidden []string
	for range 3 {
		hidden = append(hidden, s.Must(t, "new-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}"))
	}
	var got copies
	watch(t, p, a, &got)
	got.input()
	time.Sleep(copyRefresh + 200*time.Millisecond)
	for _, h := range hidden {
		if pipe, _ := panePipe(t, s, h); pipe {
			t.Fatalf("SECURE: pane %s of a window not shown was piped", h)
		}
	}
	if pipe, _ := panePipe(t, s, first); !pipe {
		t.Fatal("the pane shown was not piped")
	}
	printf(t, s, hidden[0], "from a window not shown")
	time.Sleep(500 * time.Millisecond)
	if got.has(b64("from a window not shown")) {
		t.Fatal("SECURE: a copy from a window not shown was read")
	}
	s.Must(t, "select-window", "-t", hidden[1])
	got.input()
	if !tmuxtest.Eventually(3*time.Second, func() bool { pipe, _ := panePipe(t, s, hidden[1]); return pipe }) {
		t.Fatal("the window chosen was not piped")
	}
	if !tmuxtest.Eventually(3*time.Second, func() bool { pipe, _ := panePipe(t, s, first); return !pipe }) {
		t.Fatal("the window left kept its pipe")
	}
}

// SECURE: a piped pane moved out of the window shown, to another
// session (move-window, join-pane), loses the watch's pipe once the
// panes are listed again (an input), and its copies do not reach the
// watch. (Until then, the engine drops a copy from a pane not in the
// window shown: PaneVisible, TestTerminalProgramCopySwitchedAway.)
func TestWatchCopiesSwitchedAway(t *testing.T) {
	for _, how := range []string{"move-window", "join-pane"} {
		t.Run(how, func(t *testing.T) {
			s := tmuxtest.Start(t)
			p := newProv(t, s)
			a, b := newID(), newID()
			create(t, p, a)
			create(t, p, b)
			pa, pb := "=lem-"+a+":", "=lem-"+b+":"
			moved := s.Must(t, "split-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}")
			var got copies
			watch(t, p, a, &got)
			if !tmuxtest.Eventually(3*time.Second, func() bool { pipe, _ := panePipe(t, s, moved); return pipe }) {
				t.Fatal("no pipe on the pane to move")
			}
			if how == "move-window" {
				s.Must(t, "break-pane", "-d", "-s", moved, "-t", pa+"5")
				// Its own window, now in b's session, shown there.
				s.Must(t, "move-window", "-s", pa+"5", "-t", pb+"5")
				s.Must(t, "select-window", "-t", pb+"5")
			} else {
				s.Must(t, "join-pane", "-d", "-s", moved, "-t", pb)
			}
			got.input()
			if !tmuxtest.Eventually(3*time.Second, func() bool { pipe, _ := panePipe(t, s, moved); return !pipe }) {
				t.Fatal("SECURE: the moved pane kept the watch's pipe")
			}
			printf(t, s, moved, "from the moved pane")
			time.Sleep(500 * time.Millisecond)
			if got.has(b64("from the moved pane")) {
				t.Fatal("SECURE: another session's copy reached the watch")
			}
		})
	}
}

// A control-mode client on Lem's server (one an older engine left, or the
// user's own) is said once in the log, at the engine's first Observe, and
// left be: the engine never detaches one (on tmux before 3.7 that can
// crash the server itself).
func TestControlClientsLogged(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	a := newID()
	create(t, p, a)
	cmd := exec.Command(s.Bin, "-N", "-S", s.Sock, "-C", "attach-session", "-t", "=lem-"+a)
	cmd.Env = s.Env()
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stdout = io.Discard
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = in.Close(); _ = cmd.Wait() }()
	if !tmuxtest.Eventually(3*time.Second, func() bool { return s.ControlClients(t, "lem-"+a) == 1 }) {
		t.Fatal("no control client")
	}
	var buf strings.Builder
	var mu sync.Mutex
	log.SetOutput(writerFunc(func(b []byte) (int, error) { mu.Lock(); defer mu.Unlock(); return buf.Write(b) }))
	defer log.SetOutput(os.Stderr)
	for range 2 {
		if _, _, err := p.Observe(context.Background(), nil); err != nil {
			t.Fatal(err)
		}
	}
	mu.Lock()
	got := buf.String()
	mu.Unlock()
	if n := strings.Count(got, "control-mode client(s) attached"); n != 1 || !strings.Contains(got, fmt.Sprint(cmd.Process.Pid)) {
		t.Fatalf("logged %d times, want once with its pid: %q", n, got)
	}
	if n := s.ControlClients(t, "lem-"+a); n != 1 {
		t.Fatalf("SECURE: the engine detached a control client (%d left)", n)
	}
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(b []byte) (int, error) { return f(b) }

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

// An attachment is told "copy": true only if a copy can come: the tmux
// version alone is not enough, the FIFO directory must be usable too
// (none, as with XDG_RUNTIME_DIR unset; a path a pipe's command cannot
// hold, as a macOS home with a space; a relative one).
func TestCopiesSupportedNeedsCopyDir(t *testing.T) {
	s := tmuxtest.Start(t)
	ctx := context.Background()
	for _, c := range []struct{ name, dir string }{
		{"none", ""},
		{"space", filepath.Join(t.TempDir(), "Application Support", "lem", "copy")},
		{"relative", "run/lem/copy"},
	} {
		p := newProv(t, s)
		p.cfg.CopyDir = c.dir
		if p.CopiesSupported(ctx) {
			t.Errorf("%s (%q): CopiesSupported true, and no copy can come", c.name, c.dir)
		}
	}
	if runtime.GOOS != "darwin" {
		t.Setenv("XDG_RUNTIME_DIR", "")
		p := New(Config{Runner: &ExecRunner{Bin: s.Bin, Sock: s.Sock, Env: s.Env()}, Bin: s.Bin, Sock: s.Sock})
		if p.cfg.CopyDir != "" || p.CopiesSupported(ctx) {
			t.Errorf("XDG_RUNTIME_DIR unset: copy directory %q, CopiesSupported %v", p.cfg.CopyDir, p.CopiesSupported(ctx))
		}
	}
	if p := newProv(t, s); !p.CopiesSupported(ctx) {
		t.Fatal("a usable copy directory: CopiesSupported false")
	}
}

// failingUnmark is a Runner on which taking an ended pipe's token off its
// pane fails while fail is set (a tmux command client that hangs).
type failingUnmark struct {
	Runner
	mu    sync.Mutex
	fail  bool
	fails int
}

func (r *failingUnmark) Run(ctx context.Context, args ...string) (string, error) {
	if len(args) == 6 && args[0] == "if-shell" && strings.HasPrefix(args[4], "#{==:") && strings.HasPrefix(args[5], "set-option -p -u -t ") {
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.fail {
			r.fails++
			return "", errors.New("tmux if-shell: timed out")
		}
	}
	return r.Runner.Run(ctx, args...)
}

func (r *failingUnmark) set(fail bool) (fails int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.fail = fail
	return r.fails
}

// SECURE: the user pipes a pane over the engine's pipe, and taking the
// engine's token off that pane fails: the token stays live, so no sweep
// takes the user's pipe (which carries it) for an earlier engine's and
// closes it; the sweep tries again, and lets the token go once it is off.
func TestWatchCopiesUnmarkFails(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	fu := &failingUnmark{Runner: p.cfg.Runner, fail: true}
	p.cfg.Runner = fu
	p.cfg.CopyInputWindow = 600 * time.Millisecond
	a := newID()
	create(t, p, a)
	pane := s.Must(t, "display-message", "-p", "-t", "=lem-"+a+":", "#{pane_id}")
	var got copies
	stop := watch(t, p, a, &got)
	var tok string
	if !tmuxtest.Eventually(3*time.Second, func() bool { var pipe bool; pipe, tok = panePipe(t, s, pane); return pipe && tok != "" }) {
		t.Fatal("no engine pipe")
	}
	out := filepath.Join(t.TempDir(), "user.out")
	s.Must(t, "pipe-pane", "-O", "-t", pane, "cat >>"+out)
	if !tmuxtest.Eventually(3*time.Second, func() bool { return fu.set(true) > 0 }) {
		t.Fatal("the token's removal was not tried")
	}
	_ = stop()
	if pipe, now := panePipe(t, s, pane); !pipe || now != tok {
		t.Fatalf("the user's pipe with the engine's token was to stay: pipe %v, token %q", pipe, now)
	}
	if _, _, err := p.Observe(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	userSees := func(marker string) bool {
		s.Must(t, "send-keys", "-t", pane, "echo "+marker, "Enter")
		return tmuxtest.Eventually(3*time.Second, func() bool { b, _ := os.ReadFile(out); return strings.Contains(string(b), marker) })
	}
	if !userSees("after-a-sweep") {
		t.Fatal("SECURE: the sweep closed the user's pipe, which still carried a token the engine failed to take off")
	}
	if n := p.copyLiveCount(); n != 1 {
		t.Fatalf("%d live tokens, want the one not yet off its pane", n)
	}
	fu.set(false)
	if _, _, err := p.Observe(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if pipe, now := panePipe(t, s, pane); !pipe || now != "" {
		t.Fatalf("after the sweep's retry: pipe %v, token %q; want the user's pipe and no token", pipe, now)
	}
	if n := p.copyLiveCount(); n != 0 {
		t.Fatalf("%d live tokens after the token came off", n)
	}
	if !userSees("after-the-retry") {
		t.Fatal("SECURE: the retry closed the user's pipe")
	}
}

// The helper process of the copy directory's lock tests: another engine
// process of the same user, holding the copy directory until its stdin
// closes, or saying it was refused.
func TestCopyDirLockHelper(t *testing.T) {
	dir := os.Getenv("LEM_COPY_LOCK_HELPER")
	if dir == "" {
		t.Skip("helper process")
	}
	p := New(Config{Runner: &ExecRunner{Bin: "tmux"}, Sock: "/nonexistent/sock", CopyDir: dir})
	if _, err := p.copyDir(); err != nil {
		fmt.Println("refused:", err)
		return
	}
	fmt.Println("held")
	_, _ = io.Copy(io.Discard, os.Stdin)
}

// SECURE: two engine processes of one user share Lem's tmux server and
// the copy directory; one runs program copy, and the other leaves it be:
// it tells its attachments "copy": false, starts no watch, and its sweep
// neither removes the holder's FIFOs nor closes its pipes. Once the
// holder's process has ended, the other takes over (and its sweep closes
// what the ended one left).
func TestCopyDirOneEngine(t *testing.T) {
	s := tmuxtest.Start(t)
	ctx := context.Background()
	dir := s.CopyDir()
	got, holderEnd := lockHelper(t, dir)
	if got != "held" {
		t.Fatalf("the other engine process: %q", got)
	}
	// The holder's live pipe and FIFO, as its watch would have them.
	p := newProv(t, s)
	a := newID()
	create(t, p, a)
	pane := s.Must(t, "display-message", "-p", "-t", "=lem-"+a+":", "#{pane_id}")
	const tok = "00112233aabbccdd"
	fifo := filepath.Join(dir, tok)
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	hold, err := syscall.Open(fifo, syscall.O_RDONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = syscall.Close(hold) }()
	if got, err := p.cfg.Runner.Run(ctx, copyOpenArgs(pane, fifo, tok)...); err != nil || strings.TrimSpace(got) != tok {
		t.Fatalf("the holder's pipe: %q %v", got, err)
	}
	if p.CopiesSupported(ctx) {
		t.Fatal("SECURE: a second engine process of the user says copies are supported while another holds the copy directory")
	}
	wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	err = p.WatchCopies(wctx, a, func(provider.CopyInput) { t.Error("SECURE: a watch started in the second engine process") }, func(string, []byte) {})
	cancel()
	if err == nil || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("the second engine process's watch: %v, want it refused at once", err)
	}
	if _, _, err := p.Observe(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if pipe, now := panePipe(t, s, pane); !pipe || now != tok {
		t.Fatalf("SECURE: the second engine process's sweep closed the holder's pipe (pipe %v, token %q)", pipe, now)
	}
	if _, err := os.Lstat(fifo); err != nil {
		t.Fatalf("SECURE: the second engine process's sweep removed the holder's FIFO: %v", err)
	}
	// The holder ends: the lock goes with its process.
	holderEnd()
	if !tmuxtest.Eventually(3*time.Second, func() bool { return p.CopiesSupported(ctx) }) {
		t.Fatal("the holder ended, and the other engine process did not take over")
	}
	if _, _, err := p.Observe(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if pipe, now := panePipe(t, s, pane); pipe || now != "" {
		t.Fatalf("after the take-over, the ended engine's pipe is left: pipe %v, token %q", pipe, now)
	}
}

// lockHelper starts TestCopyDirLockHelper on dir in a process of its own:
// "held" (stop ends it, letting the lock go) or "refused".
func lockHelper(t *testing.T, dir string) (got string, stop func()) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run", "^TestCopyDirLockHelper$", "-test.v")
	cmd.Env = append(os.Environ(), "LEM_COPY_LOCK_HELPER="+dir)
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var once sync.Once
	stop = func() { once.Do(func() { _ = in.Close(); _ = cmd.Wait() }) }
	t.Cleanup(stop)
	said := make(chan string, 1)
	go func() {
		b := make([]byte, 4096)
		var acc string
		for {
			n, err := out.Read(b)
			acc += string(b[:n])
			if strings.Contains(acc, "held") || strings.Contains(acc, "refused") || err != nil {
				said <- acc
				_, _ = io.Copy(io.Discard, out)
				return
			}
		}
	}()
	select {
	case acc := <-said:
		switch {
		case strings.Contains(acc, "held"):
			return "held", stop
		case strings.Contains(acc, "refused"):
			stop()
			return "refused", stop
		}
		t.Fatalf("the lock helper said %q", acc)
	case <-time.After(30 * time.Second):
		t.Fatal("the lock helper said nothing")
	}
	return "", stop
}

// SECURE: the copy directory's lock, with no tmux (so the macOS runner
// runs it too: flock on a directory): another process holding it refuses
// this one; its end lets this one take it; and a directory removed and
// made again under the holder is locked again, so a second process is
// still refused (the lock on the removed directory's inode would hold
// nothing).
func TestSECURECopyLockDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "run", "copy")
	p := New(Config{Runner: &ExecRunner{Bin: "tmux"}, Sock: "/nonexistent/sock", CopyDir: dir})
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	got, stop := lockHelper(t, dir)
	if got != "held" {
		t.Fatalf("the first process: %s", got)
	}
	if _, err := p.copyDir(); !errors.Is(err, errCopyDirBusy) {
		t.Fatalf("SECURE: with another process holding the directory: %v, want it refused", err)
	}
	stop()
	if _, err := p.copyDir(); err != nil {
		t.Fatalf("the holder ended: %v", err)
	}
	if got, _ := lockHelper(t, dir); got != "refused" {
		t.Fatalf("SECURE: a second process %s the directory this one holds", got)
	}
	// Removed and made again under the holder (a new inode).
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := p.copyDir(); err != nil {
		t.Fatalf("the directory made again: %v", err)
	}
	if got, _ := lockHelper(t, dir); got != "refused" {
		t.Fatalf("SECURE: after the directory was made again, a second process %s it too", got)
	}
}

// SECURE: a reader the engine itself ended (its pipe's close failed) takes
// its token off the pane all the same: a pipe the user opens there later
// never carries it, and no sweep closes that pipe for an earlier engine's.
func TestWatchCopiesUnblockedUnmarks(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	fc := &failingClose{Runner: p.cfg.Runner}
	p.cfg.Runner = fc
	const window = 600 * time.Millisecond
	p.cfg.CopyInputWindow = window
	a := newID()
	create(t, p, a)
	pane := s.Must(t, "display-message", "-p", "-t", "=lem-"+a+":", "#{pane_id}")
	var got copies
	stop := watch(t, p, a, &got)
	defer func() { _ = stop() }()
	if !tmuxtest.Eventually(3*time.Second, func() bool { pipe, tok := panePipe(t, s, pane); return pipe && tok != "" }) {
		t.Fatal("no engine pipe")
	}
	// The window ends, the close fails, and the engine ends the reader.
	if !tmuxtest.Eventually(window+3*time.Second, func() bool { return p.copyLiveCount() == 0 }) {
		t.Fatal("the reader was not ended")
	}
	if _, tok := panePipe(t, s, pane); tok != "" {
		t.Fatalf("SECURE: the token %q stayed on the pane after the engine ended its reader", tok)
	}
	fc.pass(true)
	out := filepath.Join(t.TempDir(), "user.out")
	s.Must(t, "pipe-pane", "-O", "-t", pane, "cat >>"+out)
	if _, _, err := p.Observe(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	s.Must(t, "send-keys", "-t", pane, "echo still-the-users", "Enter")
	if !tmuxtest.Eventually(3*time.Second, func() bool { b, _ := os.ReadFile(out); return strings.Contains(string(b), "still-the-users") }) {
		t.Fatal("SECURE: the sweep closed the user's pipe")
	}
}

// With no usable copy directory the process runs no watch, but an earlier
// engine's pipe and token are still its sweep's to close and take off.
func TestSweepWithoutCopyDir(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	p.cfg.CopyDir = ""
	a := newID()
	create(t, p, a)
	pa := "=lem-" + a + ":"
	pane := s.Must(t, "display-message", "-p", "-t", pa, "#{pane_id}")
	split := s.Must(t, "split-window", "-d", "-t", pa, "-P", "-F", "#{pane_id}")
	s.Must(t, "pipe-pane", "-O", "-t", pane, "cat >/dev/null")
	s.Must(t, "set-option", "-p", "-t", pane, copyMarker, "fedcba9876543210")
	s.Must(t, "set-option", "-p", "-t", split, copyMarker, "0123456789abcdef")
	if _, _, err := p.Observe(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if pipe, tok := panePipe(t, s, pane); pipe || tok != "" {
		t.Fatalf("an earlier engine's pipe left: pipe %v, token %q", pipe, tok)
	}
	if _, tok := panePipe(t, s, split); tok != "" {
		t.Fatalf("a stale token left: %q", tok)
	}
}

// TestCopyFIFOShape pins the copy FIFOs' names: lem uninstall removes from
// run/copy only FIFOs of exactly this shape (install.copyFIFORE,
// internal/install/uninstall.go). A change here must change that too.
func TestCopyFIFOShape(t *testing.T) {
	for range 100 {
		tok, err := newCopyToken()
		if err != nil {
			t.Fatal(err)
		}
		if len(tok) != 16 || strings.Trim(tok, "0123456789abcdef") != "" {
			t.Fatalf("copy token %q is not 16 lowercase hex digits (install.copyFIFORE)", tok)
		}
	}
}
