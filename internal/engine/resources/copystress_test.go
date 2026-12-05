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

// controlClient is the PID of a control client of session, or 0.
func controlClient(e *env, session string) int {
	out, _ := e.srv.Run("list-clients", "-t", "="+session, "-F", "#{client_control_mode} #{client_pid}")
	for _, l := range strings.Split(out, "\n") {
		if v, ok := strings.CutPrefix(l, "1 "); ok {
			if pid, err := strconv.Atoi(v); err == nil {
				return pid
			}
		}
	}
	return 0
}

// procStat is field i (from 1, after the command) of /proc/<pid>/stat:
// 2 is the parent, 3 the process group.
func procStat(pid, i int) int {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0
	}
	f := strings.Fields(string(b[strings.LastIndexByte(string(b), ')')+1:]))
	if len(f) < i {
		return 0
	}
	v, _ := strconv.Atoi(f[i-1])
	return v
}

// standIn runs an engine stand-in (copyWatcher) with its watch on
// terminal a, and ends it after delay: "kill", SIGKILL to the engine alone
// (a crash, the OOM killer); "stop", SIGTERM to the engine's process group
// and to its keeper's and client's (a service manager's stop reaches the
// whole cgroup); "group", SIGINT to the engine's process group alone (Ctrl-C
// at a foreground engine; launchd's group kill as the engine's job ends).
// It reports whether the client outlived the engine for 3 s
// (then it is killed).
func standIn(t *testing.T, e *env, exe, a, way string, delay time.Duration) (orphan bool) {
	t.Helper()
	session := "lem-" + a
	cmd := exec.Command(exe, "-test.run=^$")
	cmd.Env = append(e.srv.Env(), "LEM_TEST_COPYWATCH="+e.srv.Bin+"|"+e.srv.Sock+"|"+a)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	pid := cmd.Process.Pid
	defer func() { _ = syscall.Kill(-pid, syscall.SIGKILL) }()
	if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.ControlClients(t, session) == 1 }) {
		t.Fatalf("%s: no control client", way)
	}
	time.Sleep(delay)
	switch way {
	case "kill":
		_ = syscall.Kill(pid, syscall.SIGKILL)
	case "group":
		_ = syscall.Kill(-pid, syscall.SIGINT)
	default:
		if pg := procStat(controlClient(e, session), 3); pg > 1 {
			_ = syscall.Kill(-pg, syscall.SIGTERM)
		}
		_ = syscall.Kill(-pid, syscall.SIGTERM)
	}
	_ = cmd.Wait()
	if tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.ControlClients(t, session) == 0 }) {
		return false
	}
	if c := controlClient(e, session); c > 0 {
		_ = syscall.Kill(c, syscall.SIGKILL)
	}
	if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.ControlClients(t, session) == 0 }) {
		t.Fatalf("%s: the control client lives on, killed", way)
	}
	return true
}

// The engine dies (SIGKILL) with its watch running: its client goes, and
// the tmux server lives (the keeper ends the client as the watch's end
// would).
func TestTerminalProgramCopyEngineKilled(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	e := newEnv(t)
	b := e.createTerminal("killed")
	for i := range 3 {
		if standIn(t, e, exe, b, "kill", 200*time.Millisecond) {
			t.Fatalf("round %d: the client outlived its engine by 3 s", i)
		}
		if _, err := e.srv.Run("has-session", "-t", "=lem-"+b); err != nil {
			t.Fatalf("SECURE: round %d: the tmux server is gone: %v", i, err)
		}
	}
}

// The tmux server outlives every way a watch ends while a pane it reads
// redraws heavily and a browser's attach client is attached (tmux 3.2 to
// 3.5 abort, taking every session, when a control client holding output it
// has not written sees its stdin end or its stdout break: implementation
// notes, "Program copy"). "end": the watch's context ends (the last
// attachment left, the engine stops). "keeper": the client's keeper is
// killed alone (SIGKILL) while the watch runs, which then ends. "kill",
// "stop" and "group": an engine stand-in running a watch is killed,
// stopped as a service manager stops it, or its process group signalled
// (standIn). A client that outlives its engine
// fails it too. Opt-in (LEM_COPY_STRESS=<rounds>, 300 at least for a
// verdict): each round takes about a second.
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
	delay := func() time.Duration { return time.Duration(50+rng.IntN(350)) * time.Millisecond }
	orphans := 0
	p := e.provider()
	inProcess := func(i int, way string) {
		t.Helper()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := make(chan error, 1)
		ins := make(chan provider.CopyInput, 1)
		go func() {
			done <- p.WatchCopies(ctx, a, func(in provider.CopyInput) { ins <- in }, func(string, []byte) {})
		}()
		if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.ControlClients(t, session) == 1 }) {
			t.Fatalf("%s %d: no control client", way, i)
		}
		(<-ins).Input()
		time.Sleep(delay())
		if way == "keeper" {
			keeper := procStat(controlClient(e, session), 2)
			if keeper <= 1 || keeper == os.Getpid() {
				t.Fatalf("keeper %d: the client's parent is %d", i, keeper)
			}
			_ = syscall.Kill(keeper, syscall.SIGKILL)
			time.Sleep(delay())
		}
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Fatalf("%s %d: the watch did not end", way, i)
		}
		if !tmuxtest.Eventually(3*time.Second, func() bool { return e.srv.ControlClients(t, session) == 0 }) {
			t.Fatalf("%s %d: the control client outlived the watch", way, i)
		}
		alive(way, i)
	}
	for i := range n {
		inProcess(i, "end")
		inProcess(i, "keeper")
		for _, way := range []string{"kill", "stop", "group"} {
			if standIn(t, e, exe, a, way, delay()) {
				orphans++
			}
			alive(way, i)
		}
	}
	t.Logf("%d rounds of an end, a keeper killed, an engine killed, an engine stopped and an engine's group signalled, under load: the tmux server lived; %d control clients outlived their engine", n, orphans)
	if orphans > 0 {
		t.Errorf("%d of %d control clients outlived their engine", orphans, 3*n)
	}
}
