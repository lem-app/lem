// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package tmux

import (
	"os"
	"path/filepath"
	"testing"
)

// a socket path the engine is handed
// (darwin's LEM_TMUX_SOCK) is used only in a directory that is this
// user's own, a real directory, and writable by no one else.
func TestCheckSocketDir(t *testing.T) {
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
		t.Error("a directory owned by another uid accepted")
	}
	for _, mode := range []os.FileMode{0o770, 0o702, 0o777, 0o777 | os.ModeSticky} {
		if err := os.Chmod(run, mode); err != nil {
			t.Fatal(err)
		}
		if err := checkSocketDir(sock, uid); err == nil {
			t.Errorf("a directory of mode %v accepted", mode)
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
		t.Error("a symlinked directory accepted")
	}
	for _, p := range []string{"", "tmux.sock", "run/tmux.sock", run + "/../run/tmux.sock", run + "//tmux.sock", filepath.Join(run, "missing", "tmux.sock")} {
		if err := checkSocketDir(p, uid); err == nil {
			t.Errorf("accepted %q", p)
		}
	}
}
