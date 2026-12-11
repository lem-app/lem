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
	"io"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
)

// oscTitle is a window title as tmux sends it to an xterm-256color client
// (its title feature: tsl ESC ] 0 ;, fsl BEL).
var oscTitle = regexp.MustCompile("\x1b\\]0;([^\x07\x1b]*)\x07")

// lockedBuffer collects an attachment's output for a test to look at.
type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// Terminal status (ADR-0015 §10; term.js, Status): units/tmux.conf's
// set-titles passes the title a program set (OSC 2) to every attach client
// as its window title, control and view alike, and its set-titles-string
// sends no title before one (tmux names a pane after the host, which is no
// program's word); a BEL reaches the client as a BEL. The terminal frame
// takes both from there.
func TestStatusTitleAndBellReachTheClient(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	host, _ := os.Hostname()
	for _, mode := range []provider.AttachMode{provider.AttachControl, provider.AttachView} {
		id := newID()
		create(t, p, id)
		// The program: a pause (the client attaches), a title, a pause, a
		// bell, a pause, a second title.
		s.Must(t, "respawn-pane", "-k", "-t", exact(id)+":",
			`sleep 1; printf '\033]2;lem build: 3/5\033\\'; sleep 0.5; printf '\007'; sleep 0.5; printf '\033]0;second\007'; exec sleep 60`)

		cmd, err := p.Attach(context.Background(), id, mode)
		if err != nil {
			t.Fatalf("%s: attach: %v", mode, err)
		}
		open := attach.Open
		if mode == provider.AttachView {
			open = attach.OpenView
		}
		st, err := open(cmd, 80, 24, func() (func(), string) { return func() {}, "" })
		if err != nil {
			t.Fatalf("%s: open: %v", mode, err)
		}
		var out lockedBuffer
		ended := make(chan struct{})
		go func() { _, _ = io.Copy(&out, st); close(ended) }()

		titles := func() []string {
			var got []string
			for _, m := range oscTitle.FindAllStringSubmatch(out.String(), -1) {
				got = append(got, m[1])
			}
			return got
		}
		if !tmuxtest.Eventually(8*time.Second, func() bool {
			ts := titles()
			return len(ts) > 0 && ts[len(ts)-1] == "second"
		}) {
			t.Fatalf("%s: titles %q, want the program's two (set-titles off?)", mode, titles())
		}
		ts := titles()
		seen := map[string]bool{}
		for _, x := range ts {
			seen[x] = true
			if x != "" && x != "lem build: 3/5" && x != "second" {
				t.Errorf("%s: a title the program did not set: %q (all: %q)", mode, x, ts)
			}
			if host != "" && strings.Contains(x, host) {
				t.Errorf("%s: the host's name as a title: %q", mode, x)
			}
		}
		if !seen["lem build: 3/5"] {
			t.Errorf("%s: the first title never came: %q", mode, ts)
		}
		// The bell: a BEL outside any OSC.
		if rest := oscTitle.ReplaceAllString(out.String(), ""); !strings.Contains(rest, "\a") {
			t.Errorf("%s: no BEL reached the client", mode)
		}
		_ = st.Close()
		<-ended
	}
}

// SECURE: a pane title is a value in set-titles-string's format, never
// format text itself: a hostile title with tmux's own format, command and
// strftime syntax reaches the client literally, and runs nothing (no file
// appears). On every tmux the Go workflow covers (3.2a, 3.3a, 3.8).
func TestStatusHostileTitleIsLiteral(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	dir := t.TempDir()
	hostile := "#(touch " + dir + "/fmt)|#{host}|%Y|#[fg=red]|##|#{pane_id}|#{E:pane_id}|$(touch " + dir + "/sh)|`touch " + dir + "/tick`"
	id := newID()
	create(t, p, id)
	// printf's %s: the title is an argument, never printf's format.
	s.Must(t, "respawn-pane", "-k", "-t", exact(id)+":",
		`sleep 1; printf '\033]2;%s\007' '`+hostile+`'; sleep 0.5; printf '\033]2;after\007'; exec sleep 60`)
	cmd, err := p.Attach(context.Background(), id, provider.AttachControl)
	if err != nil {
		t.Fatalf("attach: %v", err)
	}
	st, err := attach.Open(cmd, 80, 24, func() (func(), string) { return func() {}, "" })
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	var out lockedBuffer
	ended := make(chan struct{})
	go func() { _, _ = io.Copy(&out, st); close(ended) }()
	defer func() { _ = st.Close(); <-ended }()
	titles := func() []string {
		var got []string
		for _, m := range oscTitle.FindAllStringSubmatch(out.String(), -1) {
			got = append(got, m[1])
		}
		return got
	}
	if !tmuxtest.Eventually(8*time.Second, func() bool {
		ts := titles()
		return len(ts) > 0 && ts[len(ts)-1] == "after"
	}) {
		t.Fatalf("titles %q, want the hostile one, then after", titles())
	}
	// tmux 3.8 writes a title's "#(" as "_(" (its own guard against a job in
	// a title); every other character arrives as the program sent it.
	found := false
	for _, x := range titles() {
		if x == hostile || x == strings.Replace(hostile, "#(", "_(", 1) {
			found = true
		}
	}
	if !found {
		t.Errorf("SECURE: the hostile title did not arrive literally: %q, want %q", titles(), hostile)
	}
	// A job tmux ran would write its file on its own time: a second for
	// one to appear, then none may exist.
	ran := func() []string {
		var got []string
		for _, f := range []string{"fmt", "sh", "tick"} {
			if _, err := os.Stat(dir + "/" + f); err == nil {
				got = append(got, f)
			}
		}
		return got
	}
	tmuxtest.Eventually(time.Second, func() bool { return len(ran()) > 0 })
	for _, f := range ran() {
		t.Errorf("SECURE: the pane title ran a command: %s/%s exists", dir, f)
	}
}

// units/tmux.conf is v0.1.3's, byte for byte (an update asks for no
// terminal server restart: the installer's legacy cases). The status options
// are set on the running server by every attachment instead, on every
// supported tmux (3.2a to 3.8), the OSC 7501 feature included, which tmux
// before 3.9 does not know; set again, nothing grows. The test server here
// is started from a file without them, as a server from v0.1.10 is.
func TestStatusOptionsSetLive(t *testing.T) {
	conf, err := os.ReadFile("units/tmux.conf")
	if err != nil {
		t.Fatal(err)
	}
	for _, opt := range []string{"set-titles", "terminal-features"} {
		if strings.Contains(string(conf), opt) {
			t.Fatalf("units/tmux.conf sets %s: an update would ask for a terminal server restart", opt)
		}
	}
	s := tmuxtest.Start(t)
	if got := s.Must(t, "show-options", "-g", "-v", "set-titles"); got != "off" {
		t.Fatalf("before any attachment, set-titles %q: the test server is not a v0.1.3 one", got)
	}
	p := newProv(t, s)
	id := newID()
	create(t, p, id)
	for i := 0; i < 3; i++ {
		mode := provider.AttachControl
		if i == 1 {
			mode = provider.AttachView
		}
		if _, err := p.Attach(context.Background(), id, mode); err != nil {
			t.Fatalf("attach %d: %v", i, err)
		}
	}
	if got := s.Must(t, "show-options", "-g", "-v", "set-titles"); got != "on" {
		t.Fatalf("set-titles %q", got)
	}
	if got := s.Must(t, "show-options", "-g", "-v", "set-titles-string"); got != statusTitles {
		t.Fatalf("set-titles-string %q", got)
	}
	features := s.Must(t, "show-options", "-s", "terminal-features")
	if n := strings.Count(features, "xterm*:programstatus"); n != 1 {
		t.Fatalf("programstatus %d times in terminal-features (set again, it grew?): %q", n, features)
	}
	// tmux's own entries stay.
	if !strings.Contains(features, "terminal-features[0]") {
		t.Fatalf("terminal-features lost its own entries: %q", features)
	}
	// OSC 52 stays off whatever else changed (ADR-0003 §7).
	if got := s.Must(t, "show-options", "-s", "-v", "set-clipboard"); got != "off" {
		t.Fatalf("set-clipboard %q", got)
	}
}
