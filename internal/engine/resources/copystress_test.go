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
// bin|sock|id): it runs a program-copy watch of terminal id, with an
// input every 300 ms (so the gate stays open and the client reads), until
// it is killed.
func copyWatcher(spec string) int {
	f := strings.Split(spec, "|")
	if len(f) != 3 {
		return 2
	}
	env := os.Environ()
	p := tmux.New(tmux.Config{
		Runner: &tmux.ExecRunner{Bin: f[0], Sock: f[1], Env: env},
		Bin:    f[0], Sock: f[1], Env: env, Supervisor: func() error { return nil },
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

// The tmux server outlives every way a watch ends while a pane it reads
// redraws heavily and a browser's attach client is attached (tmux 3.2 to
// 3.5 abort, taking every session, when a control client holding output it
// has not written sees its stdin end or its stdout break: implementation
// notes, "Program copy"). "end": the watch's context ends (the last
// attachment left, the engine stops). "kill": the engine is killed
// (SIGKILL: a crash, the OOM killer), by an engine stand-in running the
// watch. "stop": the stand-in's processes, the client and its keeper
// included, are sent SIGTERM together, as a service manager stops them.
// A client that outlives its engine fails it too. Opt-in (LEM_COPY_STRESS=<ends per way>, 200 at least for a
// verdict): each end takes about half a second.
func TestTerminalProgramCopyEndsStress(t *testing.T) {
	n, _ := strconv.Atoi(os.Getenv("LEM_COPY_STRESS"))
	if n <= 0 {
		t.Skip("LEM_COPY_STRESS=<ends per way> runs it")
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
	if _, err := s.Write([]byte("exec env LEM_TEST_LOADGEN=redraw:1000000:60 " + exe + "\r")); err != nil {
		t.Fatal(err)
	}
	e.srv.Must(t, "split-window", "-d", "-t", pa, "env LEM_TEST_LOADGEN=redraw:500000:60 "+exe)
	time.Sleep(time.Second)
	if os.Getenv("LEM_COPY_STRESS_LOG") != "" {
		_ = syscall.Kill(e.srv.PID(), syscall.SIGUSR2) // tmux's server log, in its cwd
	}
	alive := func(way string, i int) {
		t.Helper()
		if _, err := e.srv.Run("has-session", "-t", "="+session); err != nil {
			if logs, _ := filepath.Glob(filepath.Join(e.srv.Home, "tmux-server-*.log")); len(logs) > 0 {
				b, _ := os.ReadFile(logs[0])
				var keep []string
				for _, l := range strings.Split(string(b), "\n") {
					if !strings.Contains(l, "%output") && (strings.Contains(l, "control") || strings.Contains(l, "fatal") ||
						strings.Contains(l, "client") || strings.Contains(l, "lost")) {
						keep = append(keep, l)
					}
				}
				t.Logf("tmux log tail:\n%s", strings.Join(keep[max(0, len(keep)-60):], "\n"))
			}
			t.Fatalf("SECURE: the tmux server is gone after %s %d: %v", way, i, err)
		}
	}
	rng := mrand.New(mrand.NewPCG(3, 4))
	orphans := 0
	// standIn runs an engine stand-in with its watch, and ends it: "kill",
	// SIGKILL to the engine alone (a crash, the OOM killer); "stop",
	// SIGTERM to its process group, the client and its keeper included
	// (a service manager's stop).
	standIn := func(i int, way string) {
		t.Helper()
		cmd := exec.Command(exe, "-test.run=^$")
		cmd.Env = append(e.srv.Env(), "LEM_TEST_COPYWATCH="+e.srv.Bin+"|"+e.srv.Sock+"|"+a)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		pid := cmd.Process.Pid
		defer func() { _ = syscall.Kill(-pid, syscall.SIGKILL) }()
		if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.ControlClients(t, session) == 1 }) {
			t.Fatalf("%s %d: no control client", way, i)
		}
		time.Sleep(time.Duration(50+rng.IntN(350)) * time.Millisecond)
		if way == "kill" {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		} else {
			_ = syscall.Kill(-pid, syscall.SIGTERM)
		}
		_ = cmd.Wait()
		if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.ControlClients(t, session) == 0 }) {
			// Left behind: counted, then killed.
			orphans++
			out, _ := e.srv.Run("list-clients", "-t", "="+session, "-F", "#{client_control_mode} #{client_pid}")
			for _, l := range strings.Split(out, "\n") {
				if pid, ok := strings.CutPrefix(l, "1 "); ok {
					if n, err := strconv.Atoi(pid); err == nil {
						_ = syscall.Kill(n, syscall.SIGKILL)
					}
				}
			}
			if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.ControlClients(t, session) == 0 }) {
				t.Fatalf("%s %d: the control client lives on, killed", way, i)
			}
		}
		alive(way, i)
	}
	p := e.provider()
	for i := range n {
		// end: the engine's own end of a watch.
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		ins := make(chan provider.CopyInput, 1)
		go func() {
			done <- p.WatchCopies(ctx, a, func(in provider.CopyInput) { ins <- in }, func(string, []byte) {})
		}()
		if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.ControlClients(t, session) == 1 }) {
			t.Fatalf("end %d: no control client", i)
		}
		(<-ins).Input()
		time.Sleep(time.Duration(50+rng.IntN(350)) * time.Millisecond)
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Fatalf("end %d: the watch did not end", i)
		}
		if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.ControlClients(t, session) == 0 }) {
			t.Fatalf("end %d: the control client outlived the watch", i)
		}
		alive("end", i)

		standIn(i, "kill")
		standIn(i, "stop")
	}
	t.Logf("%d ends, %d engine kills and %d engine stops under load: the tmux server lived; %d control clients outlived their engine", n, n, n, orphans)
	if orphans > 0 {
		t.Errorf("%d of %d control clients outlived their engine", orphans, 2*n)
	}
}
