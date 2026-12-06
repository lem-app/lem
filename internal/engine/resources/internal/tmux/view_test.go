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
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// keyCommand is the command list-keys shows for a binding.
func keyCommand(t *testing.T, s *tmuxtest.Server, table, key string) string {
	t.Helper()
	out := s.Must(t, "list-keys", "-T", table, key)
	f := strings.Fields(out)
	for i := range f {
		if f[i] == key && i > 0 && (f[i-1] == table) {
			return strings.Join(f[i+1:], " ")
		}
	}
	return out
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
// is list-keys of the distribution's tmux with units/tmux.conf loaded and
// viewerKeys applied (testdata/list-keys.Dockerfile: 3.2a Ubuntu 22.04,
// 3.3a Debian 12, 3.4 Ubuntu 24.04, 3.5a Debian 13). Each with one unsafe
// binding added is refused. 3.2a quotes a menu's commands ("switch-client
// -n") where 3.3a and later print { switch-client -n }; neither is bare,
// and the only bare detach-client in any of them is prefix d's, alone.
func TestViewerUnsafeStockBindings(t *testing.T) {
	files, err := filepath.Glob("testdata/list-keys-*.txt")
	if err != nil || len(files) < 4 {
		t.Fatalf("fixtures: %v %v", files, err)
	}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if bad := viewerUnsafe(string(b)); bad != "" {
			t.Errorf("%s: a stock binding is refused: %q", f, bad)
		}
		for _, extra := range []string{
			"bind-key    -T root         F12                  switch-client -n",
			"bind-key    -T root         MouseDown3StatusLeft display-menu -T x -x M -y W Detach d detach-client -a",
			"bind-key    -T my table     x                    detach-client -P",
		} {
			if viewerUnsafe(string(b)+extra+"\n") == "" {
				t.Errorf("SECURE: %s with %q: not refused", f, extra)
			}
		}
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
		if got := viewerUnsafe(line) != ""; got != bad {
			t.Errorf("SECURE: %s: unsafe %v", line, got)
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
