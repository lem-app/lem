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

//go:build darwin

package tmux

import (
	"context"
	"os"
	"os/exec"
	"os/user"
	"strconv"
	"strings"
	"testing"
)

// The account comes from `id -P`, and agrees with Directory Services and
// os/user.
func TestDarwinLookupAccount(t *testing.T) {
	uid := uint32(os.Getuid())
	a, err := LookupAccount(context.Background(), uid)
	if err != nil {
		t.Fatal(err)
	}
	u, err := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	if err != nil {
		t.Fatal(err)
	}
	if a.UID != uid || a.Home != u.HomeDir {
		t.Fatalf("id -P %+v, os/user home %q", a, u.HomeDir)
	}
	out, err := exec.Command("/usr/bin/dscl", "/Search", "-read", "/Users/"+u.Username, "UserShell").Output()
	if err != nil {
		t.Fatalf("dscl: %v", err)
	}
	if want := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(string(out)), "UserShell:")); a.Shell != want {
		t.Fatalf("id -P shell %q, dscl %q", a.Shell, want)
	}
	if fi, err := os.Stat(a.Shell); err != nil || fi.Mode()&0o111 == 0 {
		t.Fatalf("shell %q: %v", a.Shell, err)
	}
	if _, err := LookupAccount(context.Background(), 4242424); err == nil {
		t.Fatal("an account for uid 4242424")
	}
	t.Logf("LookupAccount(%d) from id -P: home %s, shell %s (dscl and os/user agree)", uid, a.Home, a.Shell)
}

func TestDarwinReadBootID(t *testing.T) {
	id, err := ReadBootID()
	if err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("/usr/sbin/sysctl", "-n", "kern.bootsessionuuid").Output()
	if err != nil {
		t.Fatal(err)
	}
	if want := strings.TrimSpace(string(out)); id != want {
		t.Fatalf("ReadBootID %q, sysctl -n %q", id, want)
	}
	t.Logf("ReadBootID: kern.bootsessionuuid %s", id)
}

func TestDarwinDefaultSocket(t *testing.T) {
	t.Setenv("XDG_RUNTIME_DIR", "/run/user/501") // not consulted on darwin
	t.Setenv("LEM_TMUX_SOCK", "/Users/u/.local/lib/lem/run/tmux.sock")
	if s := DefaultSocket(); s != "/Users/u/.local/lib/lem/run/tmux.sock" {
		t.Fatalf("LEM_TMUX_SOCK set: %q", s)
	}
	t.Setenv("LEM_TMUX_SOCK", "run/tmux.sock")
	if s := DefaultSocket(); s != "" {
		t.Fatalf("relative LEM_TMUX_SOCK: %q", s)
	}
	t.Setenv("LEM_TMUX_SOCK", "")
	if s := DefaultSocket(); s != "" {
		t.Fatalf("LEM_TMUX_SOCK empty: %q", s)
	}
}

// launchd is the supervisor: no systemd --user, and terminals are still
// supported when tmux is.
func TestDarwinSupervisor(t *testing.T) {
	t.Setenv("XDG_RUNTIME_DIR", "")
	p := New(Config{Runner: fakeVersion("tmux 3.8")})
	if c := p.Capabilities(context.Background()); !c.Available || c.Reason != "" {
		t.Fatalf("capabilities %+v", c)
	}
}
