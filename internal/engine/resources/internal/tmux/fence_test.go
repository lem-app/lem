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
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// fenceRunner records, for each command, whether the stand-in copy client
// was whole (had written its first line) when the command ran.
type fenceRunner struct {
	whole string // the file the stand-in writes before its first line
	mu    sync.Mutex
	calls []fenceCall
}

type fenceCall struct {
	cmd   string
	whole bool
	at    time.Time
}

func (r *fenceRunner) Run(_ context.Context, args ...string) (string, error) {
	_, err := os.Stat(r.whole)
	r.mu.Lock()
	r.calls = append(r.calls, fenceCall{args[0], err == nil, time.Now()})
	r.mu.Unlock()
	if args[0] == "new-session" {
		return "lem|N|%1|123|456", nil
	}
	return "", nil
}

func (r *fenceRunner) RunTail(context.Context, int, ...string) ([]byte, bool, error) {
	return nil, false, errors.New("not run")
}
func (r *fenceRunner) Version(context.Context) (string, error) { return "tmux 3.3a", nil }

// standInClient is a stand-in copy client that takes delay to be whole: it
// writes started at once, and whole just before its first line. While the
// file linger is in dir, one start (which removes it) leaves a child that
// holds its stdout for 1.5 s after it is killed, as the server holds a
// leaving client's until it has let it go.
func standInClient(t *testing.T, dir string, delay string) (bin, started, whole string) {
	t.Helper()
	started, whole = filepath.Join(dir, "started"), filepath.Join(dir, "whole")
	linger := filepath.Join(dir, "linger")
	bin = filepath.Join(dir, "tmux")
	script := "#!/bin/sh\nfor a in \"$@\"; do last=$a; done\n" +
		"if [ -e " + linger + " ]; then rm " + linger + "; (sleep 1.5) & fi\n" +
		": > " + started + "\nsleep " + delay + "\n: > " + whole + "\n" +
		"echo '%begin 1 1 0'; echo '%end 1 1 0'; echo \"%session-changed \\$1 ${last#=}\"\n" +
		"while read -r line; do :; done\n"
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return bin, started, whole
}

func fenceProvider(t *testing.T, dir, bin string, r Runner) *Provider {
	t.Helper()
	home := filepath.Join(dir, "home")
	if err := os.Mkdir(home, 0o700); err != nil {
		t.Fatal(err)
	}
	return New(Config{Runner: r, Bin: bin, Sock: filepath.Join(dir, "sock"),
		User:       Account{UID: uint32(os.Getuid()), Home: home, Shell: "/bin/sh"},
		Supervisor: func() error { return nil }, BootID: func() (string, error) { return "b", nil },
		Env: []string{"PATH=" + os.Getenv("PATH")}})
}

func waitFile(t *testing.T, f string, d time.Duration) time.Time {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(f); err == nil {
			return time.Now()
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("%s did not appear within %v", filepath.Base(f), d)
	return time.Time{}
}

// SECURE: tmux 3.2 to 3.6 crash (SIGSEGV, every session lost) when a
// notification for every control client is written while a control
// client identifies (fence.go). While a copy watch's client starts, none
// of the engine's actions that send one runs: new-session, kill-session,
// a scroll's copy mode, an attach client hung up on; each waits until the
// client has written its first line.
func TestWatchCopiesFencesNotifyingActions(t *testing.T) {
	dir := t.TempDir()
	bin, started, whole := standInClient(t, dir, "0.4")
	r := &fenceRunner{whole: whole}
	p := fenceProvider(t, dir, bin, r)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- p.WatchCopies(ctx, newID(), nil, func(string, []byte) {}) }()
	defer func() { cancel(); <-done }()
	waitFile(t, started, 3*time.Second)
	id := newID()
	var wg sync.WaitGroup
	var leftWhole bool
	wg.Add(4)
	go func() {
		defer wg.Done()
		if _, err := p.Create(context.Background(), id, resource.TerminalSpec{Cols: 80, Rows: 24}); err != nil {
			t.Errorf("create: %v", err)
		}
	}()
	go func() {
		defer wg.Done()
		if err := p.Stop(context.Background(), id); err != nil {
			t.Errorf("stop: %v", err)
		}
	}()
	go func() { defer wg.Done(); _ = p.Scroll(context.Background(), id, 3) }()
	go func() {
		defer wg.Done()
		leaving, gone := p.Client(id)
		leaving()
		_, err := os.Stat(whole)
		leftWhole = err == nil
		gone()
	}()
	wg.Wait()
	r.mu.Lock()
	defer r.mu.Unlock()
	want := map[string]bool{"new-session": false, "kill-session": false, "if-shell": false}
	for _, c := range r.calls {
		if _, ok := want[c.cmd]; ok {
			want[c.cmd] = true
			if !c.whole {
				t.Errorf("SECURE: tmux %s ran while a copy client identified", c.cmd)
			}
		}
	}
	for cmd, ran := range want {
		if !ran {
			t.Errorf("tmux %s did not run", cmd)
		}
	}
	if !leftWhole {
		t.Error("SECURE: an attach client was hung up on while a copy client identified")
	}
}

// SECURE: a copy watch's client starts only once every client the engine
// had marked leaving has gone, so their %client-detached is not written
// while it identifies: a stopped terminal's attach client, an attachment
// the engine hung up on, a stopped terminal's watch, a watch that ended
// (until its client's stdout has ended). And when a client
// has gone, the start first runs a tmux command (the barrier), so the
// server has read that client's end before the new client's first
// message.
func TestWatchCopiesWaitsForLeavingClients(t *testing.T) {
	for _, way := range []string{"stop", "leaving", "watch", "watch-end"} {
		t.Run(way, func(t *testing.T) {
			dir := t.TempDir()
			bin, started, whole := standInClient(t, dir, "0")
			r := &fenceRunner{whole: whole}
			p := fenceProvider(t, dir, bin, r)
			id := newID()
			var gone func()
			switch way {
			case "stop", "leaving":
				var leaving func()
				leaving, gone = p.Client(id)
				switch way {
				case "stop":
					if err := p.Stop(context.Background(), id); err != nil {
						t.Fatal(err)
					}
				case "leaving":
					leaving()
				}
			case "watch":
				ctx, cancel := context.WithCancel(context.Background())
				done := make(chan error, 1)
				go func() { done <- p.WatchCopies(ctx, id, nil, func(string, []byte) {}) }()
				waitFile(t, whole, 3*time.Second)
				_ = os.Remove(started)
				if err := p.Stop(context.Background(), id); err != nil {
					t.Fatal(err)
				}
				gone = func() { cancel(); <-done }
			case "watch-end":
				// A watch that ends: its client is killed, and goes once
				// its stdout has ended (here, 1.5 s later).
				if err := os.WriteFile(filepath.Join(dir, "linger"), nil, 0o600); err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithCancel(context.Background())
				done := make(chan error, 1)
				go func() { done <- p.WatchCopies(ctx, id, nil, func(string, []byte) {}) }()
				waitFile(t, whole, 3*time.Second)
				_ = os.Remove(started)
				cancel()
				time.Sleep(50 * time.Millisecond)
				gone = func() { <-done }
			}
			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan error, 1)
			go func() { done <- p.WatchCopies(ctx, newID(), nil, func(string, []byte) {}) }()
			defer func() { cancel(); <-done }()
			time.Sleep(400 * time.Millisecond)
			if _, err := os.Stat(started); err == nil {
				t.Fatalf("SECURE: a copy client started while a client the engine had marked leaving (%s) was still there", way)
			}
			goneAt := time.Now()
			gone()
			at := waitFile(t, started, 3*time.Second)
			r.mu.Lock()
			defer r.mu.Unlock()
			var barrier bool
			for _, c := range r.calls {
				if c.cmd == "list-sessions" && c.at.After(goneAt) && c.at.Before(at) {
					barrier = true
				}
			}
			if !barrier {
				t.Errorf("SECURE: no tmux command between the client's end (%s) and the next copy client's start", way)
			}
		})
	}
}

// SECURE: a client that went by itself (unmarked) is barriered too: the
// next start runs a tmux command before its client starts.
func TestWatchCopiesBarrierAfterAnyEnd(t *testing.T) {
	dir := t.TempDir()
	bin, started, whole := standInClient(t, dir, "0")
	r := &fenceRunner{whole: whole}
	p := fenceProvider(t, dir, bin, r)
	_, gone := p.Client(newID())
	gone()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- p.WatchCopies(ctx, newID(), nil, func(string, []byte) {}) }()
	defer func() { cancel(); <-done }()
	at := waitFile(t, started, 3*time.Second)
	r.mu.Lock()
	defer r.mu.Unlock()
	n := 0
	for _, c := range r.calls {
		if c.cmd == "list-sessions" && c.at.Before(at) {
			n++
		}
	}
	if n != 1 {
		t.Errorf("SECURE: %d tmux commands before the start after a client's end; want 1", n)
	}
}

// The fence never holds a copy client's start for ever: a client marked
// leaving that never goes holds it fenceLeaveWait at most, and a start
// whose client never writes holds the others out fenceIdentifyWait at
// most. No barrier runs when no client has gone.
func TestNotifyFenceBounded(t *testing.T) {
	var f notifyFence
	f.client("a").leave()
	t0 := time.Now()
	barriers := 0
	release := f.starting(func() { barriers++ })
	if d := time.Since(t0); d < fenceLeaveWait-100*time.Millisecond || d > fenceLeaveWait+500*time.Millisecond {
		t.Errorf("a start waited %v for a client that never went; want %v", d, fenceLeaveWait)
	}
	release()
	release() // once only
	if barriers != 0 {
		t.Errorf("%d barriers with no client gone", barriers)
	}

	dir := t.TempDir()
	bin := filepath.Join(dir, "tmux")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nwhile read -r line; do :; done\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	r := &fenceRunner{whole: filepath.Join(dir, "never")}
	p := fenceProvider(t, dir, bin, r)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- p.WatchCopies(ctx, newID(), nil, func(string, []byte) {}) }()
	defer func() { cancel(); <-done }()
	time.Sleep(100 * time.Millisecond)
	t1 := time.Now()
	if err := p.Stop(context.Background(), newID()); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t1); d > fenceIdentifyWait+500*time.Millisecond {
		t.Errorf("a stop waited %v behind a copy client that never wrote", d)
	}
}
