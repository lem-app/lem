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
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
)

// Run as the copy watch's engine stand-in, the test binary does nothing else.
func TestMain(m *testing.M) {
	if spec := os.Getenv("LEM_TEST_COPYWATCH"); spec != "" {
		os.Exit(copyWatcher(spec))
	}
	os.Exit(m.Run())
}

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
	parallel(t)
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
			t.Fatalf("round %d: the tmux server is gone: %v", i, err)
		}
		if n := e.srv.ControlClients(t, "lem-"+b); n != 0 {
			t.Fatalf("round %d: %d control clients", i, n)
		}
	}
}
