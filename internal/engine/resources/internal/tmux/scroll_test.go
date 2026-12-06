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
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// paneState is what Scroll changes: whether the pane is in a mode, and how
// far back copy mode shows ("" when it is not in copy mode).
func paneState(t *testing.T, s *tmuxtest.Server, id string) string {
	t.Helper()
	return s.Must(t, "display-message", "-p", "-t", "=lem-"+id+":", "#{pane_in_mode} #{scroll_position}")
}

// A touch drag at a shell prompt scrolls the pane's history through copy
// mode, back to the live screen at the bottom or on 0; a full-screen program
// with no mouse tracking gets cursor keys, as xterm sends for a wheel.
func TestScrollHistory(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	create(t, p, id)
	ctx := context.Background()
	s.Must(t, "send-keys", "-t", "=lem-"+id+":", "seq 1 300", "Enter")
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		n, _ := strconv.Atoi(s.Must(t, "display-message", "-p", "-t", "=lem-"+id+":", "#{history_size}"))
		return n > 250
	}) {
		t.Fatal("no history")
	}

	for _, step := range []struct {
		lines int
		want  string
	}{
		{0, "0 "},    // nothing to leave
		{-3, "0 "},   // nothing below the live screen
		{5, "1 5"},   // into copy mode, 5 lines back
		{3, "1 8"},   // on from there
		{-2, "1 6"},  // forward
		{-10, "0 "},  // past the bottom: copy mode ends (-e)
		{4, "1 4"},   // back again
		{0, "0 "},    // and straight to the live screen
		{5000, "1 "}, // clamped, and stops at the top of the history
	} {
		if err := p.Scroll(ctx, id, step.lines); err != nil {
			t.Fatalf("scroll %d: %v", step.lines, err)
		}
		got := paneState(t, s, id)
		if step.lines == 5000 {
			if !strings.HasPrefix(got, "1 ") {
				t.Fatalf("scroll %d: %q", step.lines, got)
			}
			continue
		}
		if got != step.want {
			t.Fatalf("scroll %d: pane %q, want %q", step.lines, got, step.want)
		}
	}
	if err := p.Scroll(ctx, id, 0); err != nil {
		t.Fatal(err)
	}

	// A full-screen program in the pane, not tracking the mouse: Up and Down.
	out := filepath.Join(t.TempDir(), "keys")
	s.Must(t, "send-keys", "-t", "=lem-"+id+":",
		"printf '\\033[?1049h'; stty raw -echo; dd bs=1 count=9 of="+out+" 2>/dev/null; stty sane; printf '\\033[?1049l'", "Enter")
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		return s.Must(t, "display-message", "-p", "-t", "=lem-"+id+":", "#{alternate_on}") == "1"
	}) {
		t.Fatal("no alternate screen")
	}
	for _, n := range []int{2, -1} {
		if err := p.Scroll(ctx, id, n); err != nil {
			t.Fatal(err)
		}
	}
	var got []byte
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		got, _ = os.ReadFile(out)
		return len(got) == 9
	}) {
		t.Fatalf("keys %q", got)
	}
	if string(got) != "\x1b[A\x1b[A\x1b[B" {
		t.Fatalf("keys %q, want Up Up Down", got)
	}
	if st := paneState(t, s, id); st != "0 " {
		t.Fatalf("the alternate screen went into copy mode: %q", st)
	}
}

// Scroll targets only the exact session (§4.1.2) and refuses a bad ID.
func TestScrollTarget(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	if err := p.Scroll(context.Background(), "trm_bad", 1); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Fatalf("bad id: %v", err)
	}
	id := newID()
	create(t, p, id)
	if err := p.Scroll(context.Background(), id, 1); err != nil {
		t.Fatal(err)
	}
	a := p.rec.find("if-shell")
	if a == nil || a[3] != "=lem-"+id+":" {
		t.Fatalf("argv %q", a)
	}
	for _, arg := range a[4:] {
		if strings.Contains(arg, "-t ") && strings.Count(arg, "-t =lem-"+id+":") != strings.Count(arg, "-t ") {
			t.Fatalf("a command without the exact target: %q", arg)
		}
	}
}

func TestScrollArgsClamp(t *testing.T) {
	for _, c := range []struct {
		lines int
		n     string
	}{{1, "1"}, {-7, "7"}, {MaxScroll + 1, "1000"}, {-1 << 20, "1000"}} {
		a := strings.Join(scrollArgs("=lem-x:", "", c.lines), "\x00")
		if !strings.Contains(a, " -N "+c.n+" ") {
			t.Fatalf("%d: %q", c.lines, a)
		}
	}
}

// From tmux 3.7, send-keys run from outside tmux acts for the client used
// last and refuses keys for a read-only one: with a viewer attached after
// the owner, the owner's scroll in a full-screen program still sends its
// keys (Scroll retries with -c, the owner's client), and with only the
// viewer left it sends none (review of #199, L3). Real tmux; the retry
// matters on 3.7 and later.
func TestScrollWithViewerLast(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	create(t, p, id)
	ctx := context.Background()
	sess := "=lem-" + id
	attach := func(args ...string) *exec.Cmd {
		t.Helper()
		cmd := exec.Command(s.Bin, append([]string{"-N", "-u", "-S", s.Sock, "attach-session"}, append(args, "-t", sess)...)...)
		cmd.Env = s.Env()
		tty, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait(); _ = tty.Close() })
		go func() { _, _ = io.Copy(io.Discard, tty) }()
		return cmd
	}
	owner := attach()
	if !tmuxtest.Eventually(5*time.Second, func() bool { return s.Clients(t, "lem-"+id) == 1 }) {
		t.Fatal("no owner client")
	}
	// A full-screen program, started before the viewer comes (afterwards
	// the test's own send-keys would be refused too).
	out := filepath.Join(t.TempDir(), "keys")
	s.Must(t, "send-keys", "-t", sess+":",
		"printf '\\033[?1049h'; stty raw -echo; dd bs=1 count=9 of="+out+" 2>/dev/null; stty sane; printf '\\033[?1049l'", "Enter")
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		return s.Must(t, "display-message", "-p", "-t", sess+":", "#{alternate_on}") == "1"
	}) {
		t.Fatal("no alternate screen")
	}
	time.Sleep(1100 * time.Millisecond) // client activity is kept in seconds
	attach("-f", "read-only,ignore-size")
	if !tmuxtest.Eventually(5*time.Second, func() bool { return s.Clients(t, "lem-"+id) == 2 }) {
		t.Fatal("no viewer client")
	}
	// Precondition: tmux's choice of client, for a command with none, is
	// the viewer.
	if got := s.Must(t, "display-message", "-p", "#{client_readonly}"); strings.TrimSpace(got) != "1" {
		t.Fatalf("precondition: the client tmux picks is not the viewer: client_readonly %q", got)
	}
	for _, n := range []int{2, -1} {
		if err := p.Scroll(ctx, id, n); err != nil {
			t.Fatalf("SECURE: the owner's scroll with a viewer used last: %v", err)
		}
	}
	var got []byte
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		got, _ = os.ReadFile(out)
		return len(got) == 9
	}) {
		t.Fatalf("keys %q", got)
	}
	if string(got) != "\x1b[A\x1b[A\x1b[B" {
		t.Fatalf("keys %q, want Up Up Down", got)
	}

	// Only the viewer left: on a tmux that refuses it, no keys and an
	// error; never keys typed as the viewer.
	_ = owner.Process.Kill()
	if !tmuxtest.Eventually(5*time.Second, func() bool { return s.Clients(t, "lem-"+id) == 1 }) {
		t.Fatal("the owner did not leave")
	}
	if serverCopyMode(t, s) {
		s.Must(t, "respawn-pane", "-k", "-t", sess+":", "printf '\\033[?1049h'; sleep 30")
		if !tmuxtest.Eventually(5*time.Second, func() bool {
			return s.Must(t, "display-message", "-p", "-t", sess+":", "#{alternate_on}") == "1"
		}) {
			t.Fatal("no alternate screen")
		}
		err := p.Scroll(ctx, id, 2)
		var re *resource.Error
		if !errors.As(err, &re) || re.Code != resource.ErrUnavailable || re.Message != "no client that can type is attached" {
			t.Errorf("scroll with only a viewer attached: %v", err)
		}
	}
}
