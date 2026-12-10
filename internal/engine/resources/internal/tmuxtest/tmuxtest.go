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

// Package tmuxtest runs a real tmux server for tests the way
// lem-tmux.service does: in the foreground (-D) on a private socket in a
// temporary directory, with an explicit config and an empty HOME. It never
// touches the user's tmux server or ~/.tmux.conf.
package tmuxtest

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Conf is the test copy of Lem's tmux.conf (units/tmux.conf), so tests in
// other packages need not locate it.
const Conf = `set -s exit-empty off
set -g status off
set -g history-limit 10000
set -g update-environment ""
set -s set-clipboard off
set -g default-terminal tmux-256color
set -g set-titles on
set -g set-titles-string "#{?#{==:#{pane_title},#{host}},,#{pane_title}}"
set -as terminal-features "xterm*:programstatus"
`

// Server is one running test server.
type Server struct {
	Bin  string
	Sock string
	Home string // the server's (empty) HOME
	Dir  string
	cmd  *exec.Cmd
	done chan struct{}
}

// Bin returns the tmux binary or skips the test.
func Bin(t testing.TB) string {
	t.Helper()
	bin, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux not installed")
	}
	return bin
}

// New prepares a server directory without starting a server.
func New(t testing.TB) *Server {
	t.Helper()
	dir, err := os.MkdirTemp("", "lemtmux")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	s := &Server{Bin: Bin(t), Dir: dir, Sock: filepath.Join(dir, "tmux.sock"), Home: filepath.Join(dir, "home")}
	if err := os.Mkdir(s.Home, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "tmux.conf"), []byte(Conf), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Stop)
	return s
}

// Start starts a server on a fresh directory with Lem's config.
func Start(t testing.TB) *Server {
	t.Helper()
	s := New(t)
	s.StartArgv(t, s.Bin, "-D", "-S", s.Sock, "-f", filepath.Join(s.Dir, "tmux.conf"))
	return s
}

// Env is the environment the server and test commands run with.
func (s *Server) Env() []string {
	return []string{"HOME=" + s.Home, "PATH=" + os.Getenv("PATH"), "LC_ALL=C.UTF-8", "TERM=xterm-256color"}
}

// StartArgv starts the server with an explicit argv (T10 uses the unit's
// ExecStart) and waits until it answers.
func (s *Server) StartArgv(t testing.TB, argv ...string) {
	t.Helper()
	s.cmd = exec.Command(argv[0], argv[1:]...)
	s.cmd.Env = s.Env()
	s.cmd.Dir = s.Home
	if err := s.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	s.done = make(chan struct{})
	go func() { _ = s.cmd.Wait(); close(s.done) }()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := s.Run("display-message", "-p", "x"); err == nil {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("tmux server did not come up on %s", s.Sock)
}

// Stop kills the server (lem-tmux.service stopping).
func (s *Server) Stop() {
	if s.cmd == nil || s.cmd.Process == nil {
		return
	}
	_ = s.cmd.Process.Kill()
	<-s.done
	s.cmd = nil
	_ = os.Remove(s.Sock)
}

// PID is the server's process ID.
func (s *Server) PID() int {
	if s.cmd == nil || s.cmd.Process == nil {
		return 0
	}
	return s.cmd.Process.Pid
}

// Run runs a raw tmux client command (-N -u -S sock) in the test env.
func (s *Server) Run(args ...string) (string, error) {
	full := append([]string{"-N", "-u", "-S", s.Sock}, args...)
	cmd := exec.Command(s.Bin, full...)
	cmd.Env = s.Env()
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	if err != nil {
		return out.String(), fmt.Errorf("%v: %s", err, strings.TrimSpace(errb.String()))
	}
	return strings.TrimRight(out.String(), "\n"), nil
}

// Must runs a command and fails the test on error.
func (s *Server) Must(t testing.TB, args ...string) string {
	t.Helper()
	out, err := s.Run(args...)
	if err != nil {
		t.Fatalf("tmux %v: %v", args, err)
	}
	return out
}

// Clients is the number of attached clients of a session that are not in
// control mode: the attach clients of browser attachments. The engine's
// own program-copy client (control mode) is ControlClients.
func (s *Server) Clients(t testing.TB, session string) int {
	t.Helper()
	return s.clients(session, "0")
}

// CopyDir is the copy watches' FIFO directory for a provider of this
// server: copy/ in a runtime directory of the engine's own (made by the
// watch), beside the server's socket.
func (s *Server) CopyDir() string { return filepath.Join(s.Dir, "run", "copy") }

// Pipes is the number of a session's panes that have a pipe-pane open.
func (s *Server) Pipes(t testing.TB, session string) int {
	t.Helper()
	out, err := s.Run("list-panes", "-s", "-t", "="+session, "-F", "#{pane_pipe}")
	if err != nil || out == "" {
		return 0
	}
	return strings.Count(out, "1")
}

// ControlClients is the number of control-mode clients of a session.
func (s *Server) ControlClients(t testing.TB, session string) int {
	t.Helper()
	return s.clients(session, "1")
}

func (s *Server) clients(session, control string) int {
	out, err := s.Run("list-clients", "-t", "="+session, "-F", "#{client_control_mode}")
	if err != nil || out == "" {
		return 0
	}
	n := 0
	for _, l := range strings.Split(out, "\n") {
		if l == control {
			n++
		}
	}
	return n
}

// ServerProcesses counts tmux server processes whose argv names sock.
func ServerProcesses(sock string) int {
	n := 0
	ents, _ := os.ReadDir("/proc")
	for _, e := range ents {
		if _, err := strconv.Atoi(e.Name()); err != nil {
			continue
		}
		b, err := os.ReadFile(filepath.Join("/proc", e.Name(), "cmdline"))
		if err != nil {
			continue
		}
		if bytes.Contains(b, []byte("tmux")) && bytes.Contains(b, []byte(sock)) && !bytes.Contains(b, []byte("display-message")) {
			n++
		}
	}
	return n
}

// Eventually polls cond for up to d.
func Eventually(d time.Duration, cond func() bool) bool {
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if cond() {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	return cond()
}
