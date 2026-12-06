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
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
)

func TestParseObserve(t *testing.T) {
	out := "lem|S|42|1795857079\n" +
		"lem|P|%0|0|||0||lem-trm_01ARZ3NDEKTSV4RRFFQ69G5FAV\n" +
		"lem|P|%1|1|3||1|0123456789abcdef|lem-trm_01ARZ3NDEKTSV4RRFFQ69G5FAV\n" +
		"lem|P|%2|1||9|1|-|user|name with|bars\n"
	srv, panes, err := ParseObserve(out)
	if err != nil {
		t.Fatal(err)
	}
	if srv != (Server{PID: 42, Start: 1795857079}) || len(panes) != 3 {
		t.Fatalf("got %+v %+v", srv, panes)
	}
	if panes[0].Dead || panes[0].DeadStatus != nil || !panes[1].Dead || *panes[1].DeadStatus != 3 {
		t.Fatalf("pane state misparsed: %+v %+v", panes[0], panes[1])
	}
	if panes[2].DeadStatus != nil || *panes[2].DeadSignal != 9 || panes[2].Session != "user|name with|bars" {
		t.Fatalf("free-text session name must be last and intact: %+v", panes[2])
	}
	// The pipe flag, and the engine's token (copyMarkerFormat: hex digits
	// or "-"; anything but a token's 16 is no token, nor is "").
	if panes[0].Pipe || panes[0].CopyToken != "" || !panes[1].Pipe || panes[1].CopyToken != "0123456789abcdef" || !panes[2].Pipe || panes[2].CopyToken != "" {
		t.Fatalf("pipe or token misparsed: %+v %+v %+v", panes[0], panes[1], panes[2])
	}
	if _, p, err := ParseObserve("lem|S|42|1\nlem|P|%0|0|||1|0123|x"); err != nil || p[0].CopyToken != "" {
		t.Fatalf("a short marker: %+v %v", p, err)
	}
	// An empty server (list-panes -a fails "no current target") prints
	// only the server line.
	if _, p, err := ParseObserve("lem|S|42|1795857079"); err != nil || len(p) != 0 {
		t.Fatalf("empty server: %v %v", p, err)
	}
	for _, bad := range []string{
		"",
		"lem|P|%0|0|||0||x",                           // no server line first
		"lem|S|42",                                    // short
		"lem|S|042|1",                                 // non-canonical pid
		"lem|S|42|1\nlem|P|0|0|||0||x",                // pane id without %
		"lem|S|42|1\nlem|P|%0|2|||0||x",               // pane_dead not 0/1
		"lem|S|42|1\nlem|P|%0|1|-1||0||x",             // signed status
		"lem|S|42|1\nlem|P|%0|0|||2||x",               // pane_pipe not 0/1
		"lem|S|42|1\nlem|P|%0|0|||x",                  // the format before pane_pipe
		"lem|S|42|1\nlem_P_%0_0___0__x",               // tabs or separators mangled
		"lem|S|42|1\nlem|P|%0|0|||0||",                // empty session name
		"lem|S|42|1\nlem\tP\t%0\t0\t\t\t0\t\tlem-trm", // the ADR's tab format is not ours
	} {
		if _, _, err := ParseObserve(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestParseCreate(t *testing.T) {
	pane, srv, err := ParseCreate("lem|N|%3|42|1795857079\n")
	if err != nil || pane != "%3" || srv.PID != 42 {
		t.Fatalf("%q %+v %v", pane, srv, err)
	}
	if _, _, err := ParseCreate("%3 42"); err == nil {
		t.Fatal("accepted the ADR's space format")
	}
}

func FuzzParseObserve(f *testing.F) {
	f.Add("lem|S|42|1795857079\nlem|P|%0|0|||0||lem-trm_01ARZ3NDEKTSV4RRFFQ69G5FAV\n")
	f.Add("lem|S|1|1\nlem|P|%1|1|255|9|1|0123456789abcdef|a|b|c\n")
	f.Add("lem_S_1_1\n")
	f.Fuzz(func(t *testing.T, s string) {
		srv, panes, err := ParseObserve(s)
		if err != nil {
			return
		}
		if srv.PID <= 0 || srv.Start <= 0 {
			t.Fatalf("accepted server %+v", srv)
		}
		for _, p := range panes {
			if !validPaneID(p.ID) || p.Session == "" || strings.Contains(p.Session, "\n") {
				t.Fatalf("accepted pane %+v", p)
			}
			if strings.Contains(p.ID, sep) || strings.Contains(p.ID, "\n") {
				t.Fatalf("separator inside a fixed field: %+v", p)
			}
			if p.CopyToken != "" && !copyTokenRe.MatchString(p.CopyToken) {
				t.Fatalf("accepted token %+v", p)
			}
		}
	})
}

func FuzzParseCreate(f *testing.F) {
	f.Add("lem|N|%3|42|1795857079")
	f.Fuzz(func(t *testing.T, s string) {
		pane, srv, err := ParseCreate(s)
		if err == nil && (!validPaneID(pane) || srv.PID <= 0) {
			t.Fatalf("accepted %q", s)
		}
	})
}

// noLocaleEnv is an environment with no UTF-8 hint at all: no LANG, no
// LC_*, no TMUX.
func noLocaleEnv(s *tmuxtest.Server) []string {
	return []string{"HOME=" + s.Home, "PATH=" + os.Getenv("PATH"), "TERM=xterm-256color"}
}

func rawTmux(t *testing.T, s *tmuxtest.Server, env []string, args ...string) string {
	t.Helper()
	cmd := exec.Command(s.Bin, args...)
	cmd.Env = env
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		t.Fatalf("tmux %v: %v %s", args, err, errb.String())
	}
	return strings.TrimRight(out.String(), "\n")
}

// TestTmuxTabsWithoutUTF8Locale documents the behaviour behind the fork's
// share bug (docs/fork/UPSTREAM.md): without a UTF-8 locale and without
// -u, this tmux prints a tab in format output as '_', so any parser that
// splits tmux output on tabs misreads it. It records the behaviour and
// does not fail on a tmux that leaves tabs alone.
func TestTmuxTabsWithoutUTF8Locale(t *testing.T) {
	s := tmuxtest.Start(t)
	got := rawTmux(t, s, noLocaleEnv(s), "-N", "-S", s.Sock, "display-message", "-p", "a\tb")
	withU := rawTmux(t, s, noLocaleEnv(s), "-N", "-u", "-S", s.Sock, "display-message", "-p", "a\tb")
	withLocale := rawTmux(t, s, s.Env(), "-N", "-S", s.Sock, "display-message", "-p", "a\tb")
	t.Logf("no locale: %q; with -u: %q; with LC_ALL=C.UTF-8: %q", got, withU, withLocale)
	if withU != "a\tb" || withLocale != "a\tb" {
		t.Fatalf("-u or a UTF-8 locale should keep the tab: %q %q", withU, withLocale)
	}
	if got == "a\tb" {
		t.Log("this tmux keeps tabs even without UTF-8; the '|' format is still required for older ones")
	}
}

// TestObserveFormatSurvivesNoLocale is the guard against that class of
// bug: Lem's observe output parses identically with and without a UTF-8
// locale, even when the client is run without -u.
func TestObserveFormatSurvivesNoLocale(t *testing.T) {
	s := tmuxtest.Start(t)
	s.Must(t, "new-session", "-d", "-s", "lem-trm_01ARZ3NDEKTSV4RRFFQ69G5FAV", "--", "/bin/sh", "-l")
	s.Must(t, "new-session", "-d", "-s", "user session", "--", "/bin/sh", "-l")
	parse := func(env []string, u bool) (Server, []Pane) {
		args := []string{"-N", "-S", s.Sock}
		if u {
			args = append(args, "-u")
		}
		out := rawTmux(t, s, env, append(args, observeArgs()...)...)
		srv, panes, err := ParseObserve(out)
		if err != nil {
			t.Fatalf("parse (u=%v): %v\n%s", u, err, out)
		}
		return srv, panes
	}
	s1, p1 := parse(s.Env(), true)
	s2, p2 := parse(noLocaleEnv(s), false)
	if s1 != s2 || len(p1) != 2 || len(p1) != len(p2) {
		t.Fatalf("locale changed the parse: %+v %+v / %+v %+v", s1, p1, s2, p2)
	}
	for i := range p1 {
		if p1[i].ID != p2[i].ID || p1[i].Session != p2[i].Session || p1[i].Dead != p2[i].Dead {
			t.Fatalf("pane %d differs: %+v vs %+v", i, p1[i], p2[i])
		}
	}
}
