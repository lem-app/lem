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
	"path/filepath"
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

	// S1: the macOS job gives the second user a Full Name with a colon,
	// which id -P prints raw.
	other := os.Getenv("LEM_TEST_FOREIGN_USER")
	if other == "" {
		return
	}
	ou, err := user.Lookup(other)
	if err != nil {
		t.Fatal(err)
	}
	n, _ := strconv.ParseUint(ou.Uid, 10, 32)
	raw, err := exec.Command("/usr/bin/id", "-P", ou.Uid).Output()
	if err != nil {
		t.Fatal(err)
	}
	line := strings.TrimSpace(string(raw))
	if os.Getenv("LEM_TEST_REQUIRE_LIVE") == "1" && strings.Count(line, ":") < 10 {
		t.Fatalf("id -P %s: %q has no colon in its Full Name (the job sets one)", ou.Uid, line)
	}
	b, err := LookupAccount(context.Background(), uint32(n))
	if err != nil || b.Home != ou.HomeDir || b.Shell != line[strings.LastIndex(line, ":")+1:] {
		t.Fatalf("LookupAccount(%s) for %q: %+v %v", ou.Uid, line, b, err)
	}
	t.Logf("LookupAccount(%s): id -P printed %q (%d fields); home %s, shell %s, from id -P", ou.Uid, line,
		strings.Count(line, ":")+1, b.Home, b.Shell)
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
	run := filepath.Join(t.TempDir(), "run")
	if err := os.Mkdir(run, 0o700); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(run, "tmux.sock")
	// The path is used resolved (N-V3): t.TempDir is under /var, a symlink
	// to /private/var.
	real, err := filepath.EvalSymlinks(run)
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(real, "tmux.sock")
	t.Setenv("LEM_TMUX_SOCK", sock)
	if s := DefaultSocket(); s != want {
		t.Fatalf("LEM_TMUX_SOCK in the user's own 0700 run/: %q, want %q", s, want)
	}
	link := filepath.Join(filepath.Dir(run), "link")
	if err := os.Symlink(run, link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LEM_TMUX_SOCK", filepath.Join(link, "tmux.sock"))
	if s := DefaultSocket(); s != want {
		t.Fatalf("through a symlink: %q, want the resolved %q", s, want)
	}
	t.Logf("LEM_TMUX_SOCK %s used as %s", filepath.Join(link, "tmux.sock"), want)
	// SECURE (N5): a shared directory is refused: /tmp is a symlink to
	// /private/tmp, which is world-writable.
	for _, p := range []string{"/tmp/tmux.sock", "/private/tmp/tmux.sock", "/Users/Shared/tmux.sock"} {
		t.Setenv("LEM_TMUX_SOCK", p)
		if s := DefaultSocket(); s != "" {
			t.Errorf("SECURE: LEM_TMUX_SOCK %s accepted", p)
		}
	}
	if err := os.Chmod(run, 0o770); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LEM_TMUX_SOCK", sock)
	if s := DefaultSocket(); s != "" {
		t.Errorf("SECURE: a group-writable run/ accepted")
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

// TestDarwinDefaultCopyDir pins the copy FIFO directory to copy/ beside the
// socket, ~/.local/lib/lem/run/copy: lem uninstall removes it there
// (install.copyFIFODir, internal/install/uninstall.go removeCopyFIFOs). A
// change here must change that too.
func TestDarwinDefaultCopyDir(t *testing.T) {
	sock := "/Users/u/.local/lib/lem/run/tmux.sock"
	if got, want := DefaultCopyDir(sock), filepath.Join(filepath.Dir(sock), "copy"); got != want {
		t.Fatalf("DefaultCopyDir(%q) = %q, want %q (install.copyFIFODir)", sock, got, want)
	}
	if got := DefaultCopyDir(""); got != "" {
		t.Fatalf("DefaultCopyDir(\"\") = %q, want \"\"", got)
	}
}
