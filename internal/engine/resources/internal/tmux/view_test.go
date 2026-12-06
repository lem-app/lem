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
	"log"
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
	if serverCopyMode(t, s) {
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
// commands (viewerAudit): there every binding refused for them is one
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
		ro := auditedReadOnly(t, v)
		copyMode := ro["copy-mode"] || ro["send-keys"]
		if want := v == "3.7a" || v == "3.8"; copyMode != want {
			t.Errorf("%s: copy mode for read-only clients %v", v, copyMode)
		}
		// As a tmux before 3.7 reads them, none is refused.
		if bad := viewerUnsafe(string(b), auditedReadOnly(t, "3.6a")); bad != "" {
			t.Errorf("%s: a stock binding is refused: %q", f, bad)
		}
		// With copy mode: what is refused is only what viewerCopyKeys
		// rebinds.
		rest, wrapped := string(b), 0
		for {
			bad := viewerUnsafe(rest, ro)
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
			if viewerUnsafe(string(b)+extra+"\n", ro) == "" {
				t.Errorf("SECURE: %s with %q: not refused", f, extra)
			}
		}
	}
}

// viewerCopyRebind wraps a binding that runs copy-mode or send-keys as a
// command of its own, keeps its repeat flag and note, escapes a key that
// ends in ; and leaves what it cannot pass back as it was printed: a \;
// that may be an argument (send-keys \; types a semicolon) rather than a
// separator included (review of #199, L2).
func TestViewerCopyRebind(t *testing.T) {
	commands := map[string]bool{}
	for _, c := range []string{"copy-mode", "send-keys", "send", "select-pane", "selectp", "if-shell", "display-menu", "switch-client"} {
		commands[c] = true
	}
	for line, want := range map[string][]string{
		"0  [ copy-mode":                                     {"bind-key", "-T", "t", "[", "if-shell", "-F", "1", "copy-mode "},
		`0 Enter\ copy\ mode [ copy-mode`:                    {"bind-key", "-N", "Enter copy mode", "-T", "t", "[", "if-shell", "-F", "1", "copy-mode "},
		`0 a\\b\"c\;\ d PPage copy-mode -u`:                  {"bind-key", "-N", `a\b"c; d`, "-T", "t", "PPage", "if-shell", "-F", "1", "copy-mode -u"},
		"1  Up send-keys -X cursor-up":                       {"bind-key", "-r", "-T", "t", "Up", "if-shell", "-F", "1", "send-keys -X cursor-up"},
		"0  ; send-keys -X jump-again":                       {"bind-key", "-T", "t", `\;`, "if-shell", "-F", "1", "send-keys -X jump-again"},
		"0  M-; send -X jump-again":                          {"bind-key", "-T", "t", `M-\;`, "if-shell", "-F", "1", "send -X jump-again"},
		`0  MouseDown1Pane select-pane -t = \; send-keys -M`: {"bind-key", "-T", "t", "MouseDown1Pane", "if-shell", "-F", "1", "select-pane -t = ; send-keys -M"},
		`0  x send-keys -X a  \;  copy-mode`:                 {"bind-key", "-T", "t", "x", "if-shell", "-F", "1", "send-keys -X a  ;  copy-mode"},
		`0  x send-keys "a \; b" \; copy-mode`:               nil, // a \; that may be quoted
		`0  x send-keys \;`:                                  nil, // ends in ;
		`0  x send-keys \; Enter`:                            nil, // a ; key, not a separator
		`0  x send-keys \; \; copy-mode`:                     nil, // two in a row
		`0  x send-keys a \; nosuchcommand`:                  nil,
		`0  x send-keys a \;\; copy-mode`:                    nil,
		"0  x if-shell -F 1 { copy-mode }":                   nil, // nested: not the binding's
		`0  x display-menu -T "send-keys" x`:                 nil,
		"0  x select-pane":                                   nil,
		"0  x nosuchcommand copy-mode":                       nil,
		"0  x":                                               nil,
		"0 x copy-mode":                                      nil, // no note field
		`0 a\`:                                               nil,
		"2  x copy-mode":                                     nil,
		"":                                                   nil,
	} {
		got, ok := viewerCopyRebind("t", line, commands)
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
	notes := s.Must(t, "list-keys", "-N") // the prefix ? list, before any rebind
	s.Must(t, viewerKeys...)              // rebound on every tmux
	if got := s.Must(t, "list-keys", "-N"); got != notes {
		t.Errorf("viewerKeys lost a note:\n%s\nwas\n%s", got, notes)
	}
	before := map[string][]string{}
	for _, table := range viewerCopyTables {
		before[table] = tableBindings(t, s, table)
	}
	if _, err := p.Attach(context.Background(), id, provider.AttachView); err != nil {
		t.Fatalf("view attach: %v", err)
	}
	if got := s.Must(t, "list-keys", "-N"); got != notes {
		t.Errorf("the rebinds lost a note (review of #199, L1):\n%s\nwas\n%s", got, notes)
	}
	ro := serverReadOnly(t, s)
	copyMode := ro["copy-mode"] || ro["send-keys"]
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
			if bad := viewerUnsafe(l, ro); bad != "" && !viewerHarmless[l] {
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
	// The test types faster than a person. tmux takes a key for part of a
	// paste when it comes within assume-paste-time (1 ms) of the key
	// before and that one came as fast (server_client_assume_paste): it
	// skips the key tables, and copy mode drops it. prefix PageUp is two
	// keys in one write; the q after it, typed as soon as the poll below
	// sees copy mode, could land inside that millisecond and be lost (the
	// flake on b5185a5, tmux 3.3a: owner's "q" still "1 22"). With paste
	// detection off every key goes through the key tables, which is what
	// this checks; a key that does nothing still fails it.
	s.Must(t, "set-option", "-t", sess+":", "assume-paste-time", "0")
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
	// History to scroll: seq has printed its last line.
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		out, err := s.Run("capture-pane", "-p", "-t", sess+":")
		return err == nil && slices.Contains(strings.Split(out, "\n"), "200")
	}) {
		t.Fatal("precondition: seq 1 200 never finished")
	}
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
		// (send-keys here stands for a command no read-only client runs:
		// so it is before 3.7, below.)
		for _, v := range []string{"3.2a", "3.6a"} {
			if got := viewerUnsafe(line, auditedReadOnly(t, v)) != ""; got != bad {
				t.Errorf("SECURE: %s: %s: unsafe %v", v, line, got)
			}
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
		if got := viewerUnsafe(line, auditedReadOnly(t, "3.7")) != ""; got != bad {
			t.Errorf("SECURE: %s: unsafe %v with copy mode", line, got)
		}
		if viewerUnsafe(line, auditedReadOnly(t, "3.6b")) != "" {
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
		for _, v := range []string{"3.6a", "3.8"} {
			if got := viewerUnsafe(line, auditedReadOnly(t, v)) != ""; got != bad {
				t.Errorf("SECURE: %s: %s: unsafe %v", v, line, got)
			}
		}
	}
}

// auditedReadOnly is viewerAudit's read-only set for release v.
func auditedReadOnly(t *testing.T, v string) map[string]bool {
	t.Helper()
	ro, why := viewerAudited(v)
	if why != "" {
		t.Fatalf("%s: %s", v, why)
	}
	return ro
}

// serverReadOnly is the read-only set of the test's tmux server, by the
// server's own version.
func serverReadOnly(t *testing.T, s *tmuxtest.Server) map[string]bool {
	t.Helper()
	return auditedReadOnly(t, strings.TrimSpace(s.Must(t, "display-message", "-p", "#{version}")))
}

func serverCopyMode(t *testing.T, s *tmuxtest.Server) bool {
	t.Helper()
	ro := serverReadOnly(t, s)
	return ro["copy-mode"] || ro["send-keys"]
}

// The audit table: releases, oldest first; every command in a set is one
// the guard refuses (by name and by alias), detach-client with an
// argument; copy-mode and send-keys from 3.7 exactly. A version not in it
// is refused, newer ones with "update Lem" (review of #199, M2).
func TestViewerAudited(t *testing.T) {
	for i, a := range viewerAudit {
		if !releaseRe.MatchString(a.version) {
			t.Errorf("%q is not a release", a.version)
		}
		if i > 0 && !releaseLess(viewerAudit[i-1].version, a.version) {
			t.Errorf("%s after %s", a.version, viewerAudit[i-1].version)
		}
		if !slices.IsSorted(a.readOnly) {
			t.Errorf("%s: not sorted: %q", a.version, a.readOnly)
		}
		ro := auditedReadOnly(t, a.version)
		for _, c := range a.readOnly {
			if !viewerCommandUnsafe(c, []string{"-x"}, ro) {
				t.Errorf("SECURE: %s: %s is read-only and not refused", a.version, c)
			}
		}
		for alias, c := range tmuxAliases {
			if ro[c] && !viewerCommandUnsafe(alias, []string{"-x"}, ro) {
				t.Errorf("SECURE: %s: alias %s of %s not refused", a.version, alias, c)
			}
		}
		if want := !releaseLess(a.version, "3.7"); ro["copy-mode"] != want || ro["send-keys"] != want {
			t.Errorf("%s: copy-mode %v, send-keys %v", a.version, ro["copy-mode"], ro["send-keys"])
		}
	}
	for _, v := range []string{"3.2", "3.3a", "3.6b", "3.7c", "3.8", " 3.8\n"} {
		if _, why := viewerAudited(v); why != "" {
			t.Errorf("%q: %s", v, why)
		}
	}
	for v, newer := range map[string]bool{
		"3.8a": true, "3.9": true, "3.10": true, "4.0": true,
		"next-3.9": false, "master": false, "openbsd-7.5": false, "3.8-rc": false,
		"3.2b": false, "3.1c": false, "": false,
	} {
		ro, why := viewerAudited(v)
		if ro != nil || why == "" {
			t.Errorf("SECURE: %q: served", v)
			continue
		}
		if got := strings.Contains(why, "newer than Lem has checked"); got != newer {
			t.Errorf("%q: %s", v, why)
		}
		if !strings.Contains(why, "update Lem") {
			t.Errorf("%q: %s", v, why)
		}
	}
	if !releaseLess("3.9", "3.10") || releaseLess("3.10", "3.9") || !releaseLess("3.7c", "3.8") || releaseLess("3.8", "3.8") {
		t.Error("releaseLess")
	}
}

// versionRunner reports a tmux -V (the binary on PATH) and, if server is
// set, a server #{version}, each as told; the rest goes to the server.
type versionRunner struct {
	Runner
	client string
	server *string
}

func (r versionRunner) Version(context.Context) (string, error) { return "tmux " + r.client, nil }

func (r versionRunner) Run(ctx context.Context, args ...string) (string, error) {
	if r.server != nil && len(args) == 3 && args[0] == "display-message" && args[2] == "#{version}" {
		return *r.server + "\n", nil
	}
	return r.Runner.Run(ctx, args...)
}

// The guard goes by the tmux server's own version, read at each attach and
// each check, never by tmux -V of the binary on PATH (review of #199, M1):
// a tmux upgraded under a running engine starts a newer server.
func TestViewerServerVersion(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	id := newID()
	create(t, p, id)
	ctx := context.Background()
	copyMode := serverCopyMode(t, s)
	// The binary on PATH says the opposite of the server.
	lie := "3.8"
	if copyMode {
		lie = "3.6a"
	}
	p.rec.Runner = versionRunner{Runner: p.rec.Runner, client: lie}
	p.mu.Lock()
	p.version = ""
	p.mu.Unlock()
	s.Must(t, "bind-key", "-T", "lemtest", "x", "copy-mode")
	_, err := p.Attach(ctx, id, provider.AttachView)
	if copyMode {
		if resource.CodeOf(err) != resource.ErrUnavailable {
			t.Errorf("SECURE: a 3.7+ server, tmux -V %s: view attach with copy-mode bound: %v", lie, err)
		}
		if got := keyCommand(t, s, "prefix", "["); !strings.HasPrefix(got, "if-shell") {
			t.Errorf("SECURE: a 3.7+ server, tmux -V %s: prefix [ not rewrapped: %q", lie, got)
		}
	} else if err != nil {
		t.Errorf("a server before 3.7, tmux -V %s: %v", lie, err)
	}
	s.Must(t, "unbind-key", "-T", "lemtest", "x")
	if _, err := p.Attach(ctx, id, provider.AttachView); err != nil {
		t.Fatalf("view attach: %v", err)
	}

	// The server is replaced mid-share: each check reads it again. One
	// not in viewerAudit is refused, with the reason logged once.
	real := strings.TrimSpace(s.Must(t, "display-message", "-p", "#{version}"))
	server := real
	p.rec.Runner = versionRunner{Runner: p.rec.Runner, client: lie, server: &server}
	var logged strings.Builder
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	if err := p.CheckViewers(ctx); err != nil {
		t.Fatalf("check on %s: %v", real, err)
	}
	for _, v := range []string{"3.9", "3.9", "next-3.9"} {
		server = v
		err := p.CheckViewers(ctx)
		var re *resource.Error
		if !errors.As(err, &re) || re.Code != resource.ErrUnavailable || !strings.Contains(re.Detail, "update Lem") {
			t.Errorf("SECURE: check on tmux %s: %v", v, err)
		}
		if _, err := p.Attach(ctx, id, provider.AttachView); resource.CodeOf(err) != resource.ErrUnavailable {
			t.Errorf("SECURE: view attach on tmux %s: %v", v, err)
		}
	}
	if n := strings.Count(logged.String(), "view attachments refused: tmux 3.9 is newer than Lem has checked"); n != 1 {
		t.Errorf("logged %d times:\n%s", n, logged.String())
	}
	if !strings.Contains(logged.String(), `tmux version "next-3.9" is not one Lem has checked`) {
		t.Errorf("not logged:\n%s", logged.String())
	}
	server = real
	if err := p.CheckViewers(ctx); err != nil {
		t.Fatalf("check on %s again: %v", real, err)
	}
}

// The tmux canary (.github/workflows/tmux-canary.yml, scripts/tmux-canary.sh)
// runs this with LEM_TMUX_READONLY naming docker/tmux-canary.Dockerfile's
// readonly.txt: CMD_READONLY of every tmux release from 3.2 and of master,
// read from their source. It fails when a release is not in viewerAudit or
// differs from it, when master differs from the newest, or when an alias
// is not in tmuxAliases. Elsewhere it is skipped.
func TestViewerAuditCanary(t *testing.T) {
	path := os.Getenv("LEM_TMUX_READONLY")
	if path == "" {
		t.Skip("LEM_TMUX_READONLY not set (the tmux canary sets it)")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var latest string
	sets := map[string][]string{}
	var releases []string
	for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		f := strings.Fields(line)
		switch {
		case len(f) == 2 && f[0] == "latest":
			latest = f[1]
		case len(f) == 2 && f[0] == "release":
			releases = append(releases, f[1])
		case len(f) == 3:
			sets[f[0]] = append(sets[f[0]], f[1])
			if f[2] != "-" && tmuxAliases[f[2]] != f[1] {
				t.Errorf("%s: alias %s of %s is not in tmuxAliases (viewaudit.go)", f[0], f[2], f[1])
			}
		default:
			t.Fatalf("readonly.txt: %q", line)
		}
	}
	if latest == "" || len(releases) < len(viewerAudit) || len(sets["master"]) == 0 {
		t.Fatalf("readonly.txt: latest %q, %d releases, master %q", latest, len(releases), sets["master"])
	}
	audited := map[string][]string{}
	for _, a := range viewerAudit {
		audited[a.version] = a.readOnly
	}
	what := "read its CMD_READONLY commands (cmd-*.c), how a read-only client's keys and mouse reach a binding " +
		"(server_client_key_callback, key_bindings_dispatch) and its default bindings (list-keys), then add it to " +
		"viewerAudit (internal/engine/resources/internal/tmux/viewaudit.go), testdata/list-keys-<v>.txt and ADR-0010 §16 item 7"
	if _, ok := audited[latest]; !ok {
		t.Errorf("tmux %s is released and Lem refuses view attachments on it until it is audited: %s", latest, what)
	}
	for _, v := range releases {
		got := sets[v]
		slices.Sort(got)
		want, ok := audited[v]
		switch {
		case !ok:
			t.Errorf("tmux %s (CMD_READONLY %q) is not in viewerAudit: %s", v, got, what)
		case !slices.Equal(got, want):
			t.Errorf("SECURE: tmux %s: CMD_READONLY %q, viewerAudit says %q: correct viewerAudit, and audit the difference", v, got, want)
		}
	}
	for v := range audited {
		if !slices.Contains(releases, v) {
			t.Errorf("viewerAudit has %s, which tmux has not released", v)
		}
	}
	newest := viewerAudit[len(viewerAudit)-1]
	m := sets["master"]
	slices.Sort(m)
	if !slices.Equal(m, newest.readOnly) {
		t.Errorf("tmux master: CMD_READONLY %q, %s's %q: the next release will differ; audit the change before it ships", m, newest.version, newest.readOnly)
	}
	t.Logf("latest %s; %d releases checked; master %q", latest, len(releases), sets["master"])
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
	v := strings.TrimSpace(s.Must(t, "display-message", "-p", "#{version}"))
	err = p.Notify(context.Background(), id, "#(touch /tmp/x) joined")
	if releaseLess(v, "3.3") {
		// This tmux's display-message has no -c: no join line at all
		// (TestNotifyOnTmux32a), here from the real server.
		if !errors.Is(err, ErrNoNotify) {
			t.Fatalf("tmux %s: notify: %v, want ErrNoNotify", v, err)
		}
		t.Skipf("tmux %s: no join line to check", v)
	}
	if err != nil {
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

// SECURE: on tmux 3.2a, whose display-message has no -c, there is no join
// line at all. Without -c the line would go to the client tmux picks (the
// one used last), which may be attached to another terminal: there, its
// people would read who joined this one. Two sessions, a client on each:
// no display-message is sent, to anyone.
func TestNotifyOnTmux32a(t *testing.T) {
	s := tmuxtest.Start(t)
	p := newProv(t, s)
	p.rec.Runner = tmux32a{p.rec.Runner}
	id, other := newID(), newID()
	create(t, p, id)
	create(t, p, other)
	for _, sess := range []string{id, other} {
		cmd := exec.Command(s.Bin, "-N", "-u", "-S", s.Sock, "attach-session", "-t", "="+SessionName(sess))
		cmd.Env = s.Env()
		tty, err := pty.Start(cmd)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait(); _ = tty.Close() })
		go func() { _, _ = io.Copy(io.Discard, tty) }()
		if !tmuxtest.Eventually(5*time.Second, func() bool { return s.Clients(t, SessionName(sess)) == 1 }) {
			t.Fatal("no client")
		}
	}
	if err := p.Notify(context.Background(), id, "Bob joined"); !errors.Is(err, ErrNoNotify) {
		t.Fatalf("notify: %v", err)
	}
	p.rec.mu.Lock()
	defer p.rec.mu.Unlock()
	for _, a := range p.rec.args {
		if a[0] == "display-message" && a[1] != "-c" {
			t.Fatalf("SECURE: a join line without its client: %q", a)
		}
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
