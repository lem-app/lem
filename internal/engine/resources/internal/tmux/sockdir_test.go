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
	"os"
	"path/filepath"
	"testing"
)

// SECURE (review macos-runtime-1 N5): a socket path the engine is handed
// (darwin's LEM_TMUX_SOCK) is used only in a directory that is this
// user's own, a real directory, and writable by no one else.
func TestSECURECheckSocketDir(t *testing.T) {
	uid := os.Geteuid()
	run := filepath.Join(t.TempDir(), "run")
	if err := os.Mkdir(run, 0o700); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(run, "tmux.sock")
	if err := checkSocketDir(sock, uid); err != nil {
		t.Fatalf("the user's own 0700 directory: %v", err)
	}
	if err := os.Chmod(run, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := checkSocketDir(sock, uid); err != nil {
		t.Fatalf("0755: %v", err)
	}
	if err := checkSocketDir(sock, uid+1); err == nil {
		t.Error("SECURE: a directory owned by another uid accepted")
	}
	for _, mode := range []os.FileMode{0o770, 0o702, 0o777, 0o777 | os.ModeSticky} {
		if err := os.Chmod(run, mode); err != nil {
			t.Fatal(err)
		}
		if err := checkSocketDir(sock, uid); err == nil {
			t.Errorf("SECURE: a directory of mode %v accepted", mode)
		}
	}
	if err := os.Chmod(run, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(filepath.Dir(run), "link")
	if err := os.Symlink(run, link); err != nil {
		t.Fatal(err)
	}
	if err := checkSocketDir(filepath.Join(link, "tmux.sock"), uid); err == nil {
		t.Error("SECURE: a symlinked directory accepted")
	}
	for _, p := range []string{"", "tmux.sock", "run/tmux.sock", run + "/../run/tmux.sock", run + "//tmux.sock", filepath.Join(run, "missing", "tmux.sock")} {
		if err := checkSocketDir(p, uid); err == nil {
			t.Errorf("accepted %q", p)
		}
	}
}
