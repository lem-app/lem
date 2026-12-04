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
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"time"
)

// Runner executes one tmux client command against Lem's server. It is the
// fork's share.Runner pattern (internal/engine/share/tmux.go), rewritten
// rather than copied: every command carries -N, the context bounds it, and
// stdout and stderr both come back so that a reachable server can be told
// from an unreachable one.
type Runner interface {
	// Run executes tmux with ClientArgs(sock) followed by args. stdout is
	// returned even when the command fails.
	Run(ctx context.Context, args ...string) (stdout string, err error)
	// RunTail is Run for a command whose output can be large: it keeps
	// only the last max bytes of stdout (cut says some were dropped).
	RunTail(ctx context.Context, max int, args ...string) (stdout []byte, cut bool, err error)
	// Version runs `tmux -V`.
	Version(ctx context.Context) (string, error)
}

// ClientArgs is the preamble of every tmux command the engine issues,
// attach clients included:
//
//   - -N: never start a server. Without it an absent server would be
//     started by the engine's own command, read ~/.tmux.conf and live in
//     the engine's cgroup (ADR-0004 §4.1.1, T9).
//   - -u: the client assumes UTF-8, so format output is not sanitised by
//     the locale (the fork's tab bug, docs/fork/UPSTREAM.md).
//   - -S: Lem's private socket, never the user's default server.
func ClientArgs(sock string) []string { return []string{"-N", "-u", "-S", sock} }

// CmdError is a tmux command that ran and failed, or never completed.
type CmdError struct {
	Args     []string
	Stderr   string
	Exit     int
	TimedOut bool
	Err      error // the exec error when tmux could not be run at all
}

func (e *CmdError) Error() string {
	name := ""
	if len(e.Args) > 0 {
		name = e.Args[0]
	}
	switch {
	case e.TimedOut:
		return "tmux " + name + ": timed out"
	case e.Stderr != "":
		return "tmux " + name + ": " + e.Stderr
	case e.Err != nil:
		return "tmux " + name + ": " + e.Err.Error()
	}
	return fmt.Sprintf("tmux %s: exit %d", name, e.Exit)
}

// Unreachable reports whether err means the server could not be reached:
// no socket (ENOENT), a stale socket (ECONNREFUSED), a timeout, EAGAIN, or
// tmux not runnable at all. Every such error is transient: it never ends a
// terminal (§4.1.2, T6).
func Unreachable(err error) bool {
	var ce *CmdError
	if !errors.As(err, &ce) {
		return false
	}
	if ce.TimedOut || ce.Err != nil {
		return true
	}
	s := ce.Stderr
	return strings.HasPrefix(s, "no server running on") ||
		strings.HasPrefix(s, "error connecting to") ||
		strings.Contains(s, "server exited unexpectedly") ||
		strings.Contains(s, "lost server") ||
		strings.Contains(s, "Resource temporarily unavailable")
}

// stderrIs reports whether err is a CmdError whose stderr starts with p.
func stderrIs(err error, p string) bool {
	var ce *CmdError
	return errors.As(err, &ce) && strings.HasPrefix(ce.Stderr, p)
}

// ExecRunner runs the real tmux binary.
type ExecRunner struct {
	Bin     string        // absolute path of tmux
	Sock    string        // Lem's socket
	Timeout time.Duration // per command; 0 means 5 s
	Env     []string      // nil inherits the engine's environment
}

func (r *ExecRunner) timeout() time.Duration {
	if r.Timeout > 0 {
		return r.Timeout
	}
	return 5 * time.Second
}

// Run implements Runner.
func (r *ExecRunner) Run(ctx context.Context, args ...string) (string, error) {
	full := append(ClientArgs(r.Sock), args...)
	return r.exec(ctx, args, full)
}

// RunTail implements Runner.
func (r *ExecRunner) RunTail(ctx context.Context, max int, args ...string) ([]byte, bool, error) {
	t := &tailWriter{max: max}
	err := r.execTo(ctx, args, append(ClientArgs(r.Sock), args...), t)
	b, cut := t.bytes()
	return b, cut, err
}

// tailWriter keeps the last max bytes written to it, holding at most
// 2*max at any time.
type tailWriter struct {
	max int
	buf []byte
	cut bool
}

func (t *tailWriter) Write(p []byte) (int, error) {
	n := len(p)
	if len(p) > t.max {
		p = p[len(p)-t.max:]
		t.cut = true
		t.buf = t.buf[:0]
	}
	t.buf = append(t.buf, p...)
	if len(t.buf) > 2*t.max {
		t.buf = append(t.buf[:0], t.buf[len(t.buf)-t.max:]...)
		t.cut = true
	}
	return n, nil
}

func (t *tailWriter) bytes() ([]byte, bool) {
	if len(t.buf) > t.max {
		return t.buf[len(t.buf)-t.max:], true
	}
	return t.buf, t.cut
}

// Version implements Runner.
func (r *ExecRunner) Version(ctx context.Context) (string, error) {
	return r.exec(ctx, []string{"-V"}, []string{"-V"})
}

func (r *ExecRunner) exec(ctx context.Context, args, full []string) (string, error) {
	var stdout bytes.Buffer
	err := r.execTo(ctx, args, full, &stdout)
	return strings.TrimRight(stdout.String(), "\n"), err
}

// execTo runs tmux with stdout to w; stderr is kept for the CmdError.
func (r *ExecRunner) execTo(ctx context.Context, args, full []string, w io.Writer) error {
	ctx, cancel := context.WithTimeout(ctx, r.timeout())
	defer cancel()
	cmd := exec.CommandContext(ctx, r.Bin, full...)
	cmd.Env = r.Env
	cmd.WaitDelay = time.Second
	var stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = w, &stderr
	err := cmd.Run()
	if err == nil {
		return nil
	}
	ce := &CmdError{Args: args, Stderr: strings.TrimSpace(stderr.String())}
	var ee *exec.ExitError
	switch {
	case ctx.Err() != nil:
		ce.TimedOut = true
	case errors.As(err, &ee):
		ce.Exit = ee.ExitCode()
	default:
		ce.Err = err
	}
	return ce
}
