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
	"os/exec"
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
}

func TestViewerUnsafe(t *testing.T) {
	for line, bad := range map[string]bool{
		`bind-key    -T prefix       (                    if-shell -F 1 "switch-client -p"`:  false,
		`bind-key    -T prefix       d                    detach-client`:                     false,
		`bind-key    -T prefix       s                    choose-tree -Zs`:                   false,
		`bind-key    -T prefix       (                    switch-client -p`:                  true,
		`bind-key -r -T prefix       N                    switchc -n`:                        true,
		`bind-key    -T root         F1                   detach-client -a`:                  true,
		`bind-key    -T root         F2                   detach -s x`:                       true,
		`bind-key    -T copy-mode    q                    switch-client -n`:                  false,
		`bind-key    -T prefix       X                    detach-client \; switch-client -n`: true,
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
	if a == nil || a[len(a)-1] != "Lem: ##(touch /tmp/x) joined" {
		t.Fatalf("SECURE: display-message %q", a)
	}
	if err := p.Notify(context.Background(), "trm_x", "x"); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Fatalf("bad id: %v", err)
	}
}
