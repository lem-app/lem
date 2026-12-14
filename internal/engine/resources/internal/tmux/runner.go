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

type Runner interface {
	Run(ctx context.Context, args ...string) (stdout string, err error)
	RunTail(ctx context.Context, max int, args ...string) (stdout []byte, cut bool, err error)
	Version(ctx context.Context) (string, error)
}

// -N: never start a server (it would read ~/.tmux.conf and live in the engine's cgroup).
// -u: assume UTF-8, so format output is not sanitised by the locale.
func ClientArgs(sock string) []string { return []string{"-N", "-u", "-S", sock} }

type CmdError struct {
	Args     []string
	Stderr   string
	Exit     int
	TimedOut bool
	Err      error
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

// Transient: never ends a terminal.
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

func stderrIs(err error, p string) bool {
	var ce *CmdError
	return errors.As(err, &ce) && strings.HasPrefix(ce.Stderr, p)
}

type ExecRunner struct {
	Bin     string
	Sock    string
	Timeout time.Duration
	Env     []string
}

func (r *ExecRunner) timeout() time.Duration {
	if r.Timeout > 0 {
		return r.Timeout
	}
	return 5 * time.Second
}

func (r *ExecRunner) Run(ctx context.Context, args ...string) (string, error) {
	full := append(ClientArgs(r.Sock), args...)
	return r.exec(ctx, args, full)
}

func (r *ExecRunner) RunTail(ctx context.Context, max int, args ...string) ([]byte, bool, error) {
	t := &tailWriter{max: max}
	err := r.execTo(ctx, args, append(ClientArgs(r.Sock), args...), t)
	b, cut := t.bytes()
	return b, cut, err
}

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

func (r *ExecRunner) Version(ctx context.Context) (string, error) {
	return r.exec(ctx, []string{"-V"}, []string{"-V"})
}

func (r *ExecRunner) exec(ctx context.Context, args, full []string) (string, error) {
	var stdout bytes.Buffer
	err := r.execTo(ctx, args, full, &stdout)
	return strings.TrimRight(stdout.String(), "\n"), err
}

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
