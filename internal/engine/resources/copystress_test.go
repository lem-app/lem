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
	"context"
	mrand "math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/protocol"
)

// copyWatcher is an engine stand-in (TestMain, LEM_TEST_COPYWATCH=
// bin|sock|id|copydir): it runs a program-copy watch of terminal id, with
// an input every 300 ms (so the window stays open and the pipes read),
// until it is killed.
func copyWatcher(spec string) int {
	f := strings.Split(spec, "|")
	if len(f) != 4 {
		return 2
	}
	env := os.Environ()
	p := tmux.New(tmux.Config{
		Runner: &tmux.ExecRunner{Bin: f[0], Sock: f[1], Env: env},
		Bin:    f[0], Sock: f[1], Env: env, Supervisor: func() error { return nil }, CopyDir: f[3],
	})
	ins := make(chan provider.CopyInput, 1)
	go func() {
		in := <-ins
		for {
			in.Input()
			time.Sleep(300 * time.Millisecond)
		}
	}()
	err := p.WatchCopies(context.Background(), f[2], func(in provider.CopyInput) { ins <- in }, func(string, []byte) {})
	_, _ = os.Stderr.WriteString(err.Error() + "\n")
	return 1
}

// pipeCats are the PIDs of the processes writing a FIFO in dir: the
// pipes' cats.
func pipeCats(dir string) []int {
	var pids []int
	procs, _ := filepath.Glob("/proc/[0-9]*")
	for _, p := range procs {
		if l, err := os.Readlink(p + "/fd/1"); err == nil && strings.HasPrefix(l, dir+"/") {
			if pid, err := strconv.Atoi(filepath.Base(p)); err == nil {
				pids = append(pids, pid)
			}
		}
	}
	return pids
}

// standIn runs an engine stand-in (copyWatcher) with its watch on
// terminal a, and ends it after delay: "kill", SIGKILL to the engine
// alone (a crash, the OOM killer); "stop", SIGTERM to the engine's process
// group (a service manager's stop); "group", SIGINT to it (Ctrl-C at a
// foreground engine). Its pipes must close once the panes print (each
// pipe's cat dies writing to a FIFO no one reads; tmux then closes the
// pipe); it reports whether one outlived the engine for 3 s.
func standIn(t *testing.T, e *env, exe, a, way string, delay time.Duration) (orphan bool) {
	t.Helper()
	session := "lem-" + a
	cmd := exec.Command(exe, "-test.run=^$")
	cmd.Env = append(e.srv.Env(), "LEM_TEST_COPYWATCH="+e.srv.Bin+"|"+e.srv.Sock+"|"+a+"|"+filepath.Join(e.srv.Dir, "standin", "copy"))
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	pid := cmd.Process.Pid
	defer func() { _ = syscall.Kill(-pid, syscall.SIGKILL) }()
	if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.Pipes(t, session) > 0 }) {
		t.Fatalf("%s: no pipe", way)
	}
	time.Sleep(delay)
	switch way {
	case "kill":
		_ = syscall.Kill(pid, syscall.SIGKILL)
	case "group":
		_ = syscall.Kill(-pid, syscall.SIGINT)
	default:
		_ = syscall.Kill(-pid, syscall.SIGTERM)
	}
	_ = cmd.Wait()
	return !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.Pipes(t, session) == 0 })
}

// The engine dies (SIGKILL) with its window open: its pipes close as the
// panes print, and the tmux server lives. No control client ever comes.
func TestTerminalProgramCopyEngineKilled(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	e := newEnv(t)
	b := e.createTerminal("killed")
	pa := "=lem-" + b + ":"
	e.srv.Must(t, "send-keys", "-t", pa, "while :; do date; sleep 0.2; done", "Enter")
	for i := range 3 {
		if standIn(t, e, exe, b, "kill", 200*time.Millisecond) {
			t.Fatalf("round %d: a pipe outlived its engine by 3 s", i)
		}
		if _, err := e.srv.Run("has-session", "-t", "=lem-"+b); err != nil {
			t.Fatalf("SECURE: round %d: the tmux server is gone: %v", i, err)
		}
		if n := e.srv.ControlClients(t, "lem-"+b); n != 0 {
			t.Fatalf("SECURE: round %d: %d control clients", i, n)
		}
	}
}

// The tmux server outlives every way a watch and its pipes end while a
// pane it reads redraws heavily and a browser's attach client is attached:
// "end", the watch's context ends (the last attachment left, a typist came,
// the engine stops); "cat", a pipe's cat is killed (SIGKILL) while the
// window is open, and the watch then ends; "kill", "stop" and "group", an
// engine stand-in running a watch is killed, stopped as a service manager
// stops it, or its process group signalled (standIn). Between them, the
// user's own tmux: copy mode in and out with a copy, a split and its
// kill, a window and back, a detach. A pipe that outlives its engine
// fails it too. Opt-in (LEM_COPY_STRESS=<rounds>): each round takes about
// two seconds.
func TestTerminalProgramCopyEndsStress(t *testing.T) {
	n, _ := strconv.Atoi(os.Getenv("LEM_COPY_STRESS"))
	if n <= 0 {
		t.Skip("LEM_COPY_STRESS=<rounds> runs it")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	e := newEnv(t)
	a := e.createTerminal("stress")
	session := "lem-" + a
	l := e.lease(trm(a), protocol.ActTerminalAttach)
	s, err := e.m.openTerminalCopies(context.Background(), l, trm(a), provider.AttachControl, 80, 24, false)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	go func() {
		b := make([]byte, 64<<10)
		for {
			if _, err := s.Read(b); err != nil {
				return
			}
		}
	}()
	waitClients(t, e, a, 1, 3*time.Second)
	pa := "=" + session + ":"
	if _, err := s.Write([]byte("exec env LEM_TEST_LOADGEN=redraw:1000000:600 " + exe + "\r")); err != nil {
		t.Fatal(err)
	}
	e.srv.Must(t, "split-window", "-d", "-t", pa, "env LEM_TEST_LOADGEN=redraw:500000:600 "+exe)
	time.Sleep(time.Second)
	alive := func(way string, i int) {
		t.Helper()
		if _, err := e.srv.Run("has-session", "-t", "="+session); err != nil {
			t.Fatalf("SECURE: the tmux server is gone after %s %d: %v", way, i, err)
		}
		if n := e.srv.ControlClients(t, session); n != 0 {
			t.Fatalf("SECURE: %s %d: %d control clients", way, i, n)
		}
	}
	rng := mrand.New(mrand.NewPCG(3, 4))
	delay := func() time.Duration { return time.Duration(50+rng.IntN(350)) * time.Millisecond }
	user := func() {
		// The user's own tmux, as a person at the terminal would.
		run := func(args ...string) { _, _ = e.srv.Run(args...) }
		pane, _ := e.srv.Run("display-message", "-p", "-t", pa, "#{pane_id}")
		run("copy-mode", "-t", pane)
		run("send-keys", "-t", pane, "-X", "begin-selection")
		run("send-keys", "-t", pane, "-X", "cursor-up")
		run("send-keys", "-t", pane, "-X", "copy-selection-and-cancel")
		sp, _ := e.srv.Run("split-window", "-d", "-P", "-F", "#{pane_id}", "-t", pa, "/bin/sh")
		run("select-pane", "-t", sp)
		run("select-pane", "-t", pane)
		w, _ := e.srv.Run("new-window", "-d", "-P", "-F", "#{window_id}", "-t", pa, "/bin/sh")
		run("select-window", "-t", w)
		run("select-window", "-t", pa+"0")
		run("kill-window", "-t", w)
		run("kill-pane", "-t", sp)
		run("detach-client", "-s", "="+session)
	}
	orphans := 0
	// A provider of its own (another engine's, as the stand-ins are), with
	// a FIFO directory of its own; a new one each round, as a pane whose
	// cat was killed ("cat") is left be for copyBackoff by the engine that
	// saw it.
	dir := filepath.Join(e.srv.Dir, "inproc", "copy")
	inProcess := func(i int, way string) {
		t.Helper()
		p := tmux.New(tmux.Config{
			Runner: e.runner, Bin: e.srv.Bin, Sock: e.srv.Sock, Env: e.srv.Env(),
			Supervisor: func() error { return nil }, CopyDir: dir,
		})
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := make(chan error, 1)
		ins := make(chan provider.CopyInput, 1)
		go func() {
			done <- p.WatchCopies(ctx, a, func(in provider.CopyInput) { ins <- in }, func(string, []byte) {})
		}()
		in := <-ins
		in.Input()
		if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.Pipes(t, session) > 0 }) {
			t.Fatalf("%s %d: no pipe", way, i)
		}
		go user()
		in.Input()
		time.Sleep(delay())
		if way == "cat" {
			cats := pipeCats(dir)
			if len(cats) == 0 {
				t.Fatalf("cat %d: no pipe's cat", i)
			}
			_ = syscall.Kill(cats[rng.IntN(len(cats))], syscall.SIGKILL)
			time.Sleep(delay())
		}
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Fatalf("%s %d: the watch did not end", way, i)
		}
		if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.Pipes(t, session) == 0 }) {
			t.Fatalf("%s %d: a pipe outlived the watch", way, i)
		}
		alive(way, i)
	}
	for i := range n {
		inProcess(i, "end")
		inProcess(i, "cat")
		for _, way := range []string{"kill", "stop", "group"} {
			go user()
			if standIn(t, e, exe, a, way, delay()) {
				orphans++
			}
			alive(way, i)
		}
	}
	t.Logf("%d rounds of an end, a pipe's cat killed, an engine killed, an engine stopped and an engine's group signalled, under load and the user's own tmux: the tmux server lived; %d pipes outlived their engine", n, orphans)
	if orphans > 0 {
		t.Errorf("%d of %d pipes outlived their engine", orphans, 3*n)
	}
}
