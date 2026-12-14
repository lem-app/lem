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

// Never touches the user's tmux server or ~/.tmux.conf.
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

const Conf = `set -s exit-empty off
set -g status off
set -g history-limit 10000
set -g update-environment ""
set -s set-clipboard off
set -g default-terminal tmux-256color
`

type Server struct {
	Bin  string
	Sock string
	Home string
	Dir  string
	cmd  *exec.Cmd
	done chan struct{}
}

func Bin(t testing.TB) string {
	t.Helper()
	bin, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux not installed")
	}
	return bin
}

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

func Start(t testing.TB) *Server {
	t.Helper()
	s := New(t)
	s.StartArgv(t, s.Bin, "-D", "-S", s.Sock, "-f", filepath.Join(s.Dir, "tmux.conf"))
	return s
}

func (s *Server) Env() []string {
	return []string{"HOME=" + s.Home, "PATH=" + os.Getenv("PATH"), "LC_ALL=C.UTF-8", "TERM=xterm-256color"}
}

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

func (s *Server) Stop() {
	if s.cmd == nil || s.cmd.Process == nil {
		return
	}
	_ = s.cmd.Process.Kill()
	<-s.done
	s.cmd = nil
	_ = os.Remove(s.Sock)
}

func (s *Server) PID() int {
	if s.cmd == nil || s.cmd.Process == nil {
		return 0
	}
	return s.cmd.Process.Pid
}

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

func (s *Server) Must(t testing.TB, args ...string) string {
	t.Helper()
	out, err := s.Run(args...)
	if err != nil {
		t.Fatalf("tmux %v: %v", args, err)
	}
	return out
}

func (s *Server) Clients(t testing.TB, session string) int {
	t.Helper()
	return s.clients(session, "0")
}

func (s *Server) CopyDir() string { return filepath.Join(s.Dir, "run", "copy") }

func (s *Server) Pipes(t testing.TB, session string) int {
	t.Helper()
	out, err := s.Run("list-panes", "-s", "-t", "="+session, "-F", "#{pane_pipe}")
	if err != nil || out == "" {
		return 0
	}
	return strings.Count(out, "1")
}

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
