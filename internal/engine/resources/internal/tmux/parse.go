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
	"fmt"
	"strconv"
	"strings"
)

// Output formats. ADR-0004 §4.1.2 writes the list-panes format with tabs;
// tmux turns a tab into '_' when its client has no UTF-8 locale, which is
// how the fork's share code came to see live shares as gone
// (docs/fork/UPSTREAM.md). Lem's formats therefore:
//
//   - separate fields with '|', which tmux prints as is in any locale;
//   - start every line with a fixed tag, so a line that is not ours fails
//     the parse instead of being misread;
//   - put the one free-text field (the session name) last, so a '|' inside
//     it cannot shift the other fields;
//   - and every client runs with -u as well (ClientArgs).
//
// The observe call is two commands in one client invocation: the server
// line first (it is printed even when there are no sessions, where
// list-panes -a fails with "no current target"), then one line per pane.
const (
	sep          = "|"
	serverFormat = "lem" + sep + "S" + sep + "#{pid}" + sep + "#{start_time}"
	paneFormat   = "lem" + sep + "P" + sep + "#{pane_id}" + sep + "#{pane_dead}" + sep +
		"#{pane_dead_status}" + sep + "#{pane_dead_signal}" + sep + "#{pane_pipe}" + sep +
		copyMarkerFormat + sep + "#{session_name}"
	createFormat = "lem" + sep + "N" + sep + "#{pane_id}" + sep + "#{pid}" + sep + "#{start_time}"
)

// observeArgs is the single tmux call behind Observe.
func observeArgs() []string {
	return []string{"display-message", "-p", serverFormat, ";", "list-panes", "-a", "-F", paneFormat}
}

// Server identifies one tmux server process.
type Server struct {
	PID   int
	Start int64
}

// Pane is one line of list-panes.
type Pane struct {
	ID         string // "%N"
	Dead       bool
	DeadStatus *int // nil when the pane is live or died by a signal
	DeadSignal *int
	Pipe       bool   // a pipe-pane is open on it
	CopyToken  string // the engine's token on it (@lem-copy), or ""
	Session    string
}

// ParseObserve reads the output of observeArgs. It accepts exactly one
// server line, first, then zero or more pane lines; anything else is an
// error.
func ParseObserve(out string) (Server, []Pane, error) {
	lines := strings.Split(out, "\n")
	if len(lines) == 0 || lines[0] == "" {
		return Server{}, nil, fmt.Errorf("tmux: no server line")
	}
	srv, err := parseServerLine(lines[0])
	if err != nil {
		return Server{}, nil, err
	}
	var panes []Pane
	for _, l := range lines[1:] {
		if l == "" {
			continue
		}
		p, err := parsePaneLine(l)
		if err != nil {
			return Server{}, nil, err
		}
		panes = append(panes, p)
	}
	return srv, panes, nil
}

func parseServerLine(l string) (Server, error) {
	f := strings.Split(l, sep)
	if len(f) != 4 || f[0] != "lem" || f[1] != "S" {
		return Server{}, fmt.Errorf("tmux: malformed server line %q", l)
	}
	pid, err := posInt(f[2])
	if err != nil {
		return Server{}, fmt.Errorf("tmux: server pid: %w", err)
	}
	start, err := strconv.ParseInt(f[3], 10, 64)
	if err != nil || start <= 0 {
		return Server{}, fmt.Errorf("tmux: server start_time %q", f[3])
	}
	return Server{PID: pid, Start: start}, nil
}

func parsePaneLine(l string) (Pane, error) {
	f := strings.SplitN(l, sep, 9)
	if len(f) != 9 || f[0] != "lem" || f[1] != "P" {
		return Pane{}, fmt.Errorf("tmux: malformed pane line %q", l)
	}
	if !validPaneID(f[2]) {
		return Pane{}, fmt.Errorf("tmux: pane id %q", f[2])
	}
	p := Pane{ID: f[2], Session: f[8], CopyToken: copyToken(f[7])}
	switch f[3] {
	case "0":
	case "1":
		p.Dead = true
	default:
		return Pane{}, fmt.Errorf("tmux: pane_dead %q", f[3])
	}
	var err error
	if p.DeadStatus, err = optInt(f[4]); err != nil {
		return Pane{}, fmt.Errorf("tmux: pane_dead_status: %w", err)
	}
	if p.DeadSignal, err = optInt(f[5]); err != nil {
		return Pane{}, fmt.Errorf("tmux: pane_dead_signal: %w", err)
	}
	switch f[6] {
	case "0":
	case "1":
		p.Pipe = true
	default:
		return Pane{}, fmt.Errorf("tmux: pane_pipe %q", f[6])
	}
	if p.Session == "" {
		return Pane{}, fmt.Errorf("tmux: empty session name")
	}
	return p, nil
}

// ParseCreate reads new-session -P -F createFormat.
func ParseCreate(out string) (pane string, srv Server, err error) {
	f := strings.Split(strings.TrimSpace(out), sep)
	if len(f) != 5 || f[0] != "lem" || f[1] != "N" || !validPaneID(f[2]) {
		return "", Server{}, fmt.Errorf("tmux: malformed new-session output %q", out)
	}
	srv, err = parseServerLine("lem" + sep + "S" + sep + f[3] + sep + f[4])
	return f[2], srv, err
}

func validPaneID(s string) bool {
	if len(s) < 2 || s[0] != '%' {
		return false
	}
	_, err := posIntOrZero(s[1:])
	return err == nil
}

func posInt(s string) (int, error) {
	n, err := posIntOrZero(s)
	if err == nil && n == 0 {
		return 0, fmt.Errorf("zero")
	}
	return n, err
}

// posIntOrZero accepts only canonical decimal digits (no sign, no space).
func posIntOrZero(s string) (int, error) {
	if s == "" || len(s) > 9 || (len(s) > 1 && s[0] == '0') {
		return 0, fmt.Errorf("not a canonical integer: %q", s)
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, fmt.Errorf("not a canonical integer: %q", s)
		}
	}
	return strconv.Atoi(s)
}

func optInt(s string) (*int, error) {
	if s == "" {
		return nil, nil
	}
	n, err := posIntOrZero(s)
	if err != nil {
		return nil, err
	}
	return &n, nil
}
