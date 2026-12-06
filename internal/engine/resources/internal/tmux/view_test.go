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
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// keyCommand is the command list-keys shows for a binding. The whole
// table is listed: tmux 3.7a prints nothing for list-keys -T table key.
func keyCommand(t *testing.T, s *tmuxtest.Server, table, key string) string {
	t.Helper()
	for _, l := range strings.Split(s.Must(t, "list-keys", "-T", table), "\n") {
		f := strings.Fields(l)
		for i := range f {
			if f[i] == key && i > 0 && f[i-1] == table {
				return strings.Join(f[i+1:], " ")
			}
		}
	}
	return ""
}

// S-06 layer 2: before a view attachment the provider rebinds the default
// session-switching keys through if-shell (which a read-only client cannot
// run), so that a server started from an older tmux.conf is covered too.
func TestS06ViewAttachHardensBindings(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	create(t, p, id)
	// tmux's own defaults, as a server started before units/tmux.conf
	// carried the rebinds would have them.
	for key, cmd := range map[string]string{"(": "-p", ")": "-n", "L": "-l"} {
		s.Must(t, "bind-key", "-T", "prefix", key, "switch-client", cmd)
	}
	if _, err := p.Attach(context.Background(), id, provider.AttachView); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"(", ")", "L"} {
		if got := keyCommand(t, s, "prefix", key); !strings.HasPrefix(got, "if-shell") {
			t.Errorf("SECURE: prefix %s still runs %q for a read-only client", key, got)
		}
	}
	// A control attachment changes nothing.
	s.Must(t, "bind-key", "-T", "prefix", "(", "switch-client", "-p")
	if _, err := p.Attach(context.Background(), id, provider.AttachControl); err != nil {
		t.Fatal(err)
	}
	if got := keyCommand(t, s, "prefix", "("); !strings.HasPrefix(got, "switch-client") {
		t.Errorf("control attach rebound prefix (: %q", got)
	}
}

// S-06 layer 2: a binding added at run time that a read-only client could
// still use to leave its session, or to detach someone else, refuses
// every view attachment until it is gone.
func TestS06ViewAttachRefusedOnUnsafeBinding(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	create(t, p, id)
	for _, tc := range []struct{ bind, unbind []string }{
		{[]string{"-n", "F12", "switch-client", "-n"}, []string{"-n", "F12"}},
		{[]string{"-T", "prefix", "N", "switchc", "-t", "=other"}, []string{"-T", "prefix", "N"}},
		{[]string{"-n", "F11", "detach-client", "-a"}, []string{"-n", "F11"}},
		{[]string{"-r", "-T", "prefix", "M", "detach", "-s", "=other"}, []string{"-T", "prefix", "M"}},
		// Review finding 3 (#190): every table, every command, and the
		// rest of CMD_READONLY.
		{[]string{"-T", "lemtest", "x", "switch-client", "-r"}, []string{"-T", "lemtest", "x"}},
		{[]string{"-T", "copy-mode", "F10", "switch-client", "-n"}, []string{"-T", "copy-mode", "F10"}},
		{[]string{"-n", "F9", "detach-client", "-E", "id"}, []string{"-n", "F9"}},
		{[]string{"-n", "F8", "detach-client", "-P"}, []string{"-n", "F8"}},
		{[]string{"-n", "F7", "attach-session", "-f", "!read-only"}, []string{"-n", "F7"}},
		{[]string{"-n", "F6", "list-clients", "-F", "#(id)"}, []string{"-n", "F6"}},
		{[]string{"-n", "F5", "lsc"}, []string{"-n", "F5"}},
		{[]string{"-n", "F4", "detach-client", `\;`, "switch-client", "-n"}, []string{"-n", "F4"}},
		{[]string{"-n", "F3", "detach-client", `\;`, "list-clients"}, []string{"-n", "F3"}},
		// A table name with a space, printed unescaped by list-keys
		// (review of #190, low (b)), and one with a quote.
		{[]string{"-T", "my table", "x", "switch-client", "-n"}, []string{"-T", "my table", "x"}},
		{[]string{"-T", "a b c", "x", "detach-client", "-a"}, []string{"-T", "a b c", "x"}},
		{[]string{"-T", `a"b`, "y", "switch-client", "-n"}, []string{"-T", `a"b`, "y"}},
	} {
		s.Must(t, append([]string{"bind-key"}, tc.bind...)...)
		_, err := p.Attach(context.Background(), id, provider.AttachView)
		if resource.CodeOf(err) != resource.ErrUnavailable {
			t.Errorf("SECURE: view attach with binding %v: %v", tc.bind, err)
		}
		s.Must(t, append([]string{"unbind-key"}, tc.unbind...)...)
	}
	if _, err := p.Attach(context.Background(), id, provider.AttachView); err != nil {
		t.Fatalf("view attach once the bindings are gone: %v", err)
	}
	// Detaching oneself (prefix d, the default) is allowed: it ends only
	// the viewer's own attachment.
	if got := keyCommand(t, s, "prefix", "d"); got != "detach-client" {
		t.Fatalf("prefix d: %q", got)
	}
	// The key-table option may name any table; with a custom one holding
	// switch-client, and the session pointed at it, the attach is refused.
	s.Must(t, "bind-key", "-T", "lemviewer", "n", "switch-client", "-n")
	s.Must(t, "set-option", "-t", "="+SessionName(id)+":", "key-table", "lemviewer")
	if _, err := p.Attach(context.Background(), id, provider.AttachView); resource.CodeOf(err) != resource.ErrUnavailable {
		t.Errorf("SECURE: view attach with a key-table holding switch-client: %v", err)
	}
	s.Must(t, "unbind-key", "-T", "lemviewer", "n")
	s.Must(t, "set-option", "-u", "-t", "="+SessionName(id)+":", "key-table")
	// From tmux 3.7 a read-only client may run copy-mode and send-keys: a
	// binding of them the engine does not rebind (a table of the user's)
	// is refused there, and harmless before.
	s.Must(t, "bind-key", "-T", "lemtest", "x", "copy-mode")
	s.Must(t, "bind-key", "-T", "lemtest", "y", "send-keys", "-X", "cancel")
	_, err := p.Attach(context.Background(), id, provider.AttachView)
	if p.viewerCopyMode(context.Background()) {
		if resource.CodeOf(err) != resource.ErrUnavailable {
			t.Errorf("SECURE: view attach with copy-mode bound in a table of the user's: %v", err)
		}
	} else if err != nil {
		t.Errorf("view attach with copy-mode bound, on a tmux whose viewers cannot run it: %v", err)
	}
	s.Must(t, "unbind-key", "-T", "lemtest", "x")
	s.Must(t, "unbind-key", "-T", "lemtest", "y")
	// tmux's menus carry switch-client inside display-menu's argument,
	// which a read-only client never runs: no refusal.
	s.Must(t, "bind-key", "-n", "F2", "display-menu", "Next", "n", "switch-client -n")
	s.Must(t, "bind-key", "-n", "F1", "if-shell", "-F", "1", "switch-client -n", "detach-client -a")
	if _, err := p.Attach(context.Background(), id, provider.AttachView); err != nil {
		t.Fatalf("view attach with switch-client nested in an argument: %v", err)
	}
}

// The stock bindings of every tmux Lem supports pass viewerUnsafe: a hit
// would make "Can view" unusable on that version. testdata/list-keys-*.txt
// is list-keys of tmux with units/tmux.conf loaded and viewerKeys applied
// (testdata/list-keys.Dockerfile: 3.2a Ubuntu 22.04, 3.3a Debian 12, 3.4
// Ubuntu 24.04, 3.5a Debian 13; 3.6a, 3.7a and 3.8 built from their release
// tarballs). Each with one unsafe binding added is refused. 3.2a quotes a
// menu's commands ("switch-client -n") where 3.3a and later print
// { switch-client -n }; neither is bare, and the only bare detach-client in
// any of them is prefix d's, alone. 3.6a and later click the status line
// with switch-client -t =, 3.8 binds prefix g to switch-client -T move
// (viewerHarmless). On 3.7a and 3.8 copy-mode and send-keys are read-only
// commands (viewerCopyMode): there every binding refused for them is one
// viewerCopyKeys rewraps, in one of viewerCopyTables, and nothing else is.
func TestViewerUnsafeStockBindings(t *testing.T) {
	files, err := filepath.Glob("testdata/list-keys-*.txt")
	if err != nil || len(files) < 7 {
		t.Fatalf("fixtures: %v %v", files, err)
	}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		v := strings.TrimSuffix(strings.TrimPrefix(filepath.Base(f), "list-keys-"), ".txt")
		copyMode := viewerCopyModeVersion("tmux " + v)
		if want := v == "3.7a" || v == "3.8"; copyMode != want {
			t.Errorf("%s: copy mode for read-only clients %v", v, copyMode)
		}
		if bad := viewerUnsafe(string(b), false); bad != "" {
			t.Errorf("%s: a stock binding is refused: %q", f, bad)
		}
		// With copy mode: what is refused is only what viewerCopyKeys
		// rebinds.
		rest, wrapped := string(b), 0
		for {
			bad := viewerUnsafe(rest, copyMode)
			if bad == "" {
				break
			}
			fl := strings.Fields(bad)
			if !copyMode || len(fl) < 5 || !slices.Contains(viewerCopyTables, fl[slices.Index(fl, "-T")+1]) {
				t.Errorf("%s: a stock binding is refused: %q", f, bad)
				break
			}
			words, _ := bareWords(strings.Join(fl[slices.Index(fl, "-T")+3:], " "))
			if !slices.ContainsFunc(words, isCopyCommand) {
				t.Errorf("%s: refused, and not rebound: %q", f, bad)
				break
			}
			rest = strings.Replace(rest, bad+"\n", "", 1)
			wrapped++
		}
		if copyMode && wrapped < 100 {
			t.Errorf("%s: %d bindings to rebind, want copy mode's", f, wrapped)
		}
		for _, extra := range []string{
			"bind-key    -T root         F12                  switch-client -n",
			"bind-key    -T root         MouseDown3StatusLeft display-menu -T x -x M -y W Detach d detach-client -a",
			"bind-key    -T my table     x                    detach-client -P",
			"bind-key    -T root         MouseDown1Status     switch-client -t = -r",
			"bind-key    -T prefix       g                    switch-client -T move -r",
			"bind-key    -T x            g                    switch-client -T move",
		} {
			if viewerUnsafe(string(b)+extra+"\n", copyMode) == "" {
				t.Errorf("SECURE: %s with %q: not refused", f, extra)
			}
		}
	}
}

// viewerCopyRebind wraps a binding that runs copy-mode or send-keys as a
// command of its own, keeps its repeat flag, escapes a key that ends in ;
// and leaves what it cannot pass back as it was printed.
func TestViewerCopyRebind(t *testing.T) {
	for line, want := range map[string][]string{
		"0 [ copy-mode":                                     {"bind-key", "-T", "t", "[", "if-shell", "-F", "1", "copy-mode "},
		"1 Up send-keys -X cursor-up":                       {"bind-key", "-r", "-T", "t", "Up", "if-shell", "-F", "1", "send-keys -X cursor-up"},
		"0 ; send-keys -X jump-again":                       {"bind-key", "-T", "t", `\;`, "if-shell", "-F", "1", "send-keys -X jump-again"},
		"0 M-; send -X jump-again":                          {"bind-key", "-T", "t", `M-\;`, "if-shell", "-F", "1", "send -X jump-again"},
		`0 MouseDown1Pane select-pane -t = \; send-keys -M`: {"bind-key", "-T", "t", "MouseDown1Pane", "if-shell", "-F", "1", "select-pane -t = ; send-keys -M"},
		`0 x send-keys "a \; b" \; copy-mode`:               nil, // a \; that may be quoted
		"0 x send-keys \\;":                                 nil, // ends in ;
		"0 x if-shell -F 1 { copy-mode }":                   nil, // nested: not the binding's
		`0 x display-menu -T "send-keys" x`:                 nil,
		"0 x select-pane":                                   nil,
		"0 x":                                               nil,
		"2 x copy-mode":                                     nil,
		"":                                                  nil,
	} {
		got, ok := viewerCopyRebind("t", line)
		if ok != (want != nil) || !slices.Equal(got, want) {
			t.Errorf("%q: %q %v, want %q", line, got, ok, want)
		}
	}
}

// tableBindings is list-keys -T table, one line per binding, with its
// words joined by one space.
func tableBindings(t *testing.T, s *tmuxtest.Server, table string) []string {
	t.Helper()
	out, err := s.Run("list-keys", "-T", table)
	if err != nil {
		return nil
	}
	var lines []string
	for _, l := range strings.Split(out, "\n") {
		if f := strings.Fields(l); len(f) > 0 {
			lines = append(lines, strings.Join(f, " "))
		}
	}
	return lines
}

// On a tmux whose read-only clients may use copy mode (3.7 and later), a
// view attachment first rebinds every default binding that runs copy-mode
// or send-keys through if-shell -F 1: none is left that a viewer can run,
// no key is added or lost, and for an ordinary client the keys do what
// they did (copy mode in, scroll, out; a click selects a pane). Elsewhere
// it changes nothing. Real tmux: run on 3.2a to 3.8 (the PR has the runs).
func TestViewerCopyKeys(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	create(t, p, id)
	sess := "=" + SessionName(id)
	s.Must(t, viewerKeys...) // rebound on every tmux
	before := map[string][]string{}
	for _, table := range viewerCopyTables {
		before[table] = tableBindings(t, s, table)
	}
	if _, err := p.Attach(context.Background(), id, provider.AttachView); err != nil {
		t.Fatalf("view attach: %v", err)
	}
	copyMode := p.viewerCopyMode(context.Background())
	t.Logf("%s: copy mode for read-only clients %v", strings.TrimSpace(s.Must(t, "display-message", "-p", "#{version}")), copyMode)
	for _, table := range viewerCopyTables {
		after := tableBindings(t, s, table)
		if len(after) != len(before[table]) {
			t.Errorf("%s: %d bindings, were %d", table, len(after), len(before[table]))
		}
		changed := 0
		for i, l := range after {
			if i < len(before[table]) && l != before[table][i] {
				changed++
				if !copyMode {
					t.Errorf("%s rebound on a tmux without copy mode for viewers: %q", table, l)
				}
			}
			if bad := viewerUnsafe(l, copyMode); bad != "" && !viewerHarmless[l] {
				t.Errorf("SECURE: still runnable by a viewer: %q", l)
			}
		}
		t.Logf("%s: %d of %d bindings rebound", table, changed, len(after))
	}
	if err := p.CheckViewers(context.Background()); err != nil {
		t.Fatalf("CheckViewers after the rebinds: %v", err)
	}
	// A second view attachment rebinds nothing more.
	again := map[string][]string{}
	for _, table := range viewerCopyTables {
		again[table] = tableBindings(t, s, table)
	}
	if _, err := p.Attach(context.Background(), id, provider.AttachView); err != nil {
		t.Fatal(err)
	}
	for _, table := range viewerCopyTables {
		if !slices.Equal(tableBindings(t, s, table), again[table]) {
			t.Errorf("%s: a second view attachment changed it", table)
		}
	}

	// The owner, an ordinary client: the rebound keys still work.
	s.Must(t, "set-option", "-t", sess+":", "mouse", "on")
	cmd := exec.Command(s.Bin, "-N", "-u", "-S", s.Sock, "attach-session", "-t", sess)
	cmd.Env = s.Env()
	tty, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: 80, Rows: 24})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait(); _ = tty.Close() })
	go func() { _, _ = io.Copy(io.Discard, tty) }()
	if !tmuxtest.Eventually(5*time.Second, func() bool { return s.Clients(t, SessionName(id)) == 1 }) {
		t.Fatal("no owner client")
	}
	s.Must(t, "send-keys", "-t", sess+":", "seq 1 200", "Enter")
	time.Sleep(500 * time.Millisecond)
	mode := func() string {
		return strings.TrimSpace(s.Must(t, "display-message", "-p", "-t", sess+":", "#{pane_in_mode} #{scroll_position}"))
	}
	press := func(k, want string) {
		t.Helper()
		_, _ = tty.Write([]byte(k))
		if !tmuxtest.Eventually(3*time.Second, func() bool { return mode() == want }) {
			t.Errorf("owner's %q: %q, want %q", k, mode(), want)
		}
	}
	press("\x02[", "1 0")
	press("\x1b[5~", "1 22") // PageUp (copy-mode table), a page of 22 rows
	press("q", "0")
	press("\x02\x1b[5~", "1 22") // prefix PageUp: copy-mode -u
	press("q", "0")
	// A click selects the pane under it (root MouseDown1Pane, select-pane
	// -t = and send-keys -M, rebound on 3.7 and later).
	s.Must(t, "split-window", "-h", "-d", "-t", sess+":")
	active := func() string {
		return strings.TrimSpace(s.Must(t, "display-message", "-p", "-t", sess+":", "#{pane_index}"))
	}
	if active() != "0" {
		t.Fatalf("active pane %s", active())
	}
	_, _ = tty.Write([]byte("\x1b[<0;70;5M\x1b[<0;70;5m"))
	if !tmuxtest.Eventually(3*time.Second, func() bool { return active() == "1" }) {
		t.Errorf("owner's click on the right pane: pane %s active", active())
	}
}

func TestViewerUnsafe(t *testing.T) {
	for line, bad := range map[string]bool{
		`bind-key    -T prefix       (                    if-shell -F 1 "switch-client -p"`:               false,
		`bind-key    -T prefix       d                    detach-client`:                                  false,
		`bind-key    -T prefix       s                    choose-tree -Zs`:                                false,
		`bind-key    -T prefix       (                    switch-client -p`:                               true,
		`bind-key -r -T prefix       N                    switchc -n`:                                     true,
		`bind-key    -T root         F1                   detach-client -a`:                               true,
		`bind-key    -T root         F2                   detach -s x`:                                    true,
		`bind-key    -T copy-mode    q                    switch-client -n`:                               true,
		`bind-key    -T prefix       X                    detach-client \; switch-client -n`:              true,
		`bind-key    -T prefix       X                    detach-client \;\; switch-client`:               true,
		`bind-key    -T mine         x                    switch-client -r`:                               true,
		`bind-key    -T root         F3                   attach-session -f !read-only`:                   true,
		`bind-key    -T root         F3                   attach -t x`:                                    true,
		`bind-key    -T root         F4                   list-clients`:                                   true,
		`bind-key    -T root         F4                   lsc -F "#(id)"`:                                 true,
		`bind-key    -T root         F5                   detach-client -E id`:                            true,
		`bind-key    -T root         F5                   detach-client -P`:                               true,
		`bind-key    -T prefix       \;                   last-pane`:                                      false,
		`bind-key    -T prefix       C-z                  suspend-client`:                                 false,
		`bind-key    -T root         F6                   display-menu -x M Next n { switch-client -n }`:  false,
		`bind-key    -T root         F7                   if-shell -F 1 { switch-client -n ; detach -a }`: false,
		`bind-key    -T root         F8                   send-keys \; \; switch-client -n`:               true,
		// list-keys prints a table's name unescaped (review of #190, low
		// (b)): a space shifts the words, a quote or brace may not close.
		`bind-key    -T my table     x                    switch-client -n`:    true,
		`bind-key    -T my table     x                    lsc`:                 true,
		`bind-key    -T a b c        x                    detach-client -a`:    true,
		`bind-key    -T my table     x                    detach-client`:       false,
		`bind-key    -T my table     x                    send-keys detach`:    false,
		`bind-key    -T a"b          y                    send-keys`:           true,
		`bind-key    -T a'b          y                    send-keys`:           true,
		`bind-key    -T {            y                    send-keys`:           true,
		`bind-key    -T }            y                    send-keys`:           true,
		`bind-key    -T a\           y                    send-keys "a b"`:     false,
		`bind-key    -T x            y                    send-keys "a \" b"`:  false,
		`bind-key    -T x            y                    send-keys 'a " b'`:   false,
		`bind-key    -T x            y                    send-keys \"`:        false,
		`bind-key    -T x            y                    send-keys trailing\`: true,
		`bind-key    -T root         MouseDown3StatusLeft display-menu -T "#[align=centre]#{session_name}" -t = -x M -y W Next n { switch-client -n } Previous p { switch-client -p } '' Renumber N { move-window -r } Rename n { command-prompt -I "#S" { rename-session "%%" } } '' "New Session" s { new-session } "New Window" w { new-window }`: false,
		`not a binding`: true,
		``:              false,
	} {
		if got := viewerUnsafe(line, false) != ""; got != bad {
			t.Errorf("SECURE: %s: unsafe %v", line, got)
		}
	}
	// copy-mode and send-keys are refused only where a read-only client
	// may run them (tmux 3.7 and later), as a command of the binding.
	for line, bad := range map[string]bool{
		`bind-key    -T prefix       [                    copy-mode`:                                       true,
		`bind-key    -T prefix       PPage                copy-mode -u`:                                    true,
		`bind-key    -T copy-mode    q                    send-keys -X cancel`:                             true,
		`bind-key -r -T copy-mode    k                    send -X cursor-up`:                               true,
		`bind-key    -T root         MouseDown1Pane       select-pane -t = \; send-keys -M`:                true,
		`bind-key    -T my table     x                    send-keys -X cancel`:                             true,
		`bind-key    -T prefix       [                    if-shell -F 1 copy-mode`:                         true, // a bare word
		`bind-key    -T prefix       [                    if-shell -F 1 "copy-mode "`:                      false,
		`bind-key    -T copy-mode    Escape               if-shell -F 1 "send-keys -X cancel"`:             false,
		`bind-key    -T copy-mode    q                    if-shell -F 1 { send-keys -X cancel }`:           false,
		`bind-key    -T copy-mode    q                    if-shell -F 1 "send-keys -X cancel"`:             false,
		`bind-key    -T root         WheelUpPane          if-shell -F 1 { send-keys -M } { copy-mode -e }`: false,
	} {
		if got := viewerUnsafe(line, true) != ""; got != bad {
			t.Errorf("SECURE: %s: unsafe %v with copy mode", line, got)
		}
		if viewerUnsafe(line, false) != "" {
			t.Errorf("%s: refused where copy mode is not the viewer's", line)
		}
	}
	// The two default lines viewerHarmless passes, and only as they are.
	for line, bad := range map[string]bool{
		`bind-key    -T root         MouseDown1Status     switch-client -t =`:     false,
		`bind-key    -T prefix       g                    switch-client -T move`:  false,
		`bind-key    -T root         MouseDown1Status     switch-client -t = -r`:  true,
		`bind-key    -T root         MouseDown1Status     switch-client -t "="`:   true,
		`bind-key    -T root         MouseDown1Status     switch-client -n`:       true,
		`bind-key    -T root         MouseDown3Status     switch-client -t =`:     true,
		`bind-key    -T prefix       G                    switch-client -T move`:  true,
		`bind-key    -T prefix       g                    switch-client -T other`: true,
		`bind-key -r -T prefix       g                    switch-client -T move`:  true,
		`bind-key    -T prefix       g                    switchc -T move`:        true,
	} {
		for _, copyMode := range []bool{false, true} {
			if got := viewerUnsafe(line, copyMode) != ""; got != bad {
				t.Errorf("SECURE: %s: unsafe %v", line, got)
			}
		}
	}
}

// The versions whose read-only clients may use copy mode: 3.7 and later,
// and any tmux whose version cannot be read.
func TestViewerCopyModeVersion(t *testing.T) {
	for v, want := range map[string]bool{
		"tmux 3.2a": false, "tmux 3.5a": false, "tmux 3.6": false, "tmux 3.6b": false,
		"tmux 3.7": true, "tmux 3.7a": true, "tmux 3.8": true, "tmux 4.0": true,
		"tmux next-3.9": true, "tmux master": true, "": true,
	} {
		if got := viewerCopyModeVersion(v); got != want {
			t.Errorf("%q: %v", v, got)
		}
	}
}

// The join line: display-message on each client of the session, its text
// shown literally (every # doubled, so #(...) runs nothing) and prefixed.
func TestNotifyIsLiteral(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	create(t, p, id)
	if err := p.Notify(context.Background(), id, "nobody"); err != nil {
		t.Fatalf("no clients: %v", err)
	}
	if a := p.rec.find("display-message"); a != nil {
		t.Fatalf("a message with no client: %v", a)
	}
	cmd := exec.Command(s.Bin, "-N", "-u", "-S", s.Sock, "attach-session", "-t", "="+SessionName(id))
	cmd.Env = s.Env()
	tty, err := pty.Start(cmd)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait(); _ = tty.Close() })
	go func() { _, _ = io.Copy(io.Discard, tty) }()
	if !tmuxtest.Eventually(5*time.Second, func() bool { return s.Clients(t, SessionName(id)) == 1 }) {
		t.Fatal("no client")
	}
	if err := p.Notify(context.Background(), id, "#(touch /tmp/x) joined"); err != nil {
		t.Fatal(err)
	}
	a := p.rec.find("display-message")
	if a == nil || a[len(a)-1] != "Lem: (touch /tmp/x) joined" {
		t.Fatalf("SECURE: display-message %q", a)
	}
	// Review finding 7 (#190): what Notify sends, expanded by this tmux as
	// display-message expands it (strftime, then formats), shows exactly
	// itself, with no style, command, time, control or bidi character.
	for _, evil := range []string{
		"#[fg=red]Mallory", "#(id)", "##(id)", "#{session_name}", "%H:%M %%", "Mal‮lory", "a\x1b[31mb\x07c",
		"x y", "#[push-default]#[align=right]", "Zoë Ñandú 李", "‏RTL⁦", "#{?#{==:1,1},yes,no}",
		// The quote marks a guest's name (review of #190, low (c)).
		`"Bob left, Carol" joined (viewing)`, `"#{q:x}"`,
	} {
		if err := p.Notify(context.Background(), id, evil); err != nil {
			t.Fatal(err)
		}
		var sent string
		p.rec.mu.Lock()
		for _, a := range p.rec.args {
			if len(a) > 0 && a[0] == "display-message" {
				sent = a[len(a)-1]
			}
		}
		p.rec.mu.Unlock()
		if strings.ContainsAny(sent, "#%\x1b\x07‮ ‏⁦") {
			t.Errorf("SECURE: %q sent as %q", evil, sent)
		}
		got := strings.TrimRight(s.Must(t, "display-message", "-p", "-t", "="+SessionName(id), sent), "\n")
		if got != sent {
			t.Errorf("SECURE: %q: tmux shows %q for %q", evil, got, sent)
		}
	}
	if got := notifyText("Zoë Ñandú 李 (can type)"); got != "Zoë Ñandú 李 (can type)" {
		t.Errorf("a plain name changed: %q", got)
	}
	if err := p.Notify(context.Background(), "trm_x", "x"); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Fatalf("bad id: %v", err)
	}
}

// tmux32a answers display-message -c as tmux 3.2a does: its -c takes no
// argument, so a client name then a message is a usage error.
type tmux32a struct{ Runner }

func (r tmux32a) Run(ctx context.Context, args ...string) (string, error) {
	if len(args) > 1 && args[0] == "display-message" && args[1] == "-c" {
		return "", &CmdError{Args: args, Stderr: "usage: display-message [-aINpv] [-c target-client] [-d delay] [-F format] [-t target-pane] [message]", Exit: 1}
	}
	return r.Runner.Run(ctx, args...)
}

// On tmux 3.2a the join line goes once to the session's client.
func TestNotifyOnTmux32a(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	p.rec.Runner = tmux32a{p.rec.Runner}
	id := newID()
	create(t, p, id)
	for range 2 {
		cmd := exec.Command(s.Bin, "-N", "-u", "-S", s.Sock, "attach-session", "-t", "="+SessionName(id))
		cmd.Env = s.Env()
		tty, err := pty.Start(cmd)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait(); _ = tty.Close() })
		go func() { _, _ = io.Copy(io.Discard, tty) }()
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return s.Clients(t, SessionName(id)) == 2 }) {
		t.Fatal("no clients")
	}
	if err := p.Notify(context.Background(), id, "Bob joined"); err != nil {
		t.Fatalf("notify: %v", err)
	}
	var to []string
	p.rec.mu.Lock()
	for _, a := range p.rec.args {
		if a[0] == "display-message" && a[1] == "-t" {
			to = append(to, a[2])
		}
	}
	p.rec.mu.Unlock()
	if len(to) != 1 || to[0] != "="+SessionName(id)+":" {
		t.Fatalf("display-message -t: %q", to)
	}
}

// A view attachment opens at the window's size plus the status lines tmux
// takes from a client; anything it cannot read, or out of 2..1000, is no
// attachment.
func TestParseViewSize(t *testing.T) {
	for in, want := range map[string][2]uint16{
		"80 24 off\n": {80, 24}, "97 30 on": {97, 31}, "120 40 3": {120, 43},
		"80 24 6": {}, "80 24": {}, "80 x off": {}, "1001 24 off": {}, "80 999 2": {}, "1 24 off": {}, "": {},
	} {
		c, r, ok := parseViewSize(in)
		if ok != (want != [2]uint16{}) || c != want[0] || r != want[1] {
			t.Errorf("%q: %d %d %v", in, c, r, ok)
		}
	}
}
