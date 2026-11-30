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

package install

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// DarwinHost against the live kernel (the macOS job): getfsstat's mounts
// through the one mountinfo parser, and kern.procargs2.

func TestDarwinHostMounts(t *testing.T) {
	mi, err := DarwinHost{}.Mountinfo()
	if err != nil {
		t.Fatal(err)
	}
	m := parseMountinfo(mi)
	home, _ := os.UserHomeDir()
	if fs := fsTypeOf(m, "/"); fs != "apfs" {
		t.Fatalf("/ is %q:\n%s", fs, mi)
	}
	if fs := fsTypeOf(m, existingReal(home)); fs != "apfs" || darwinNetworkFS.MatchString(fs) {
		t.Fatalf("HOME %s is %q", home, fs)
	}
	t.Logf("getfsstat: %d mounts; / and HOME (%s) are apfs", len(m), home)
}

func TestDarwinHostExe(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	want, _ := filepath.EvalSymlinks(self)
	got, err := DarwinHost{}.Exe(os.Getpid())
	if err != nil || got != want {
		t.Fatalf("Exe(self) = %q %v, want %q", got, err, want)
	}
	// A process started through a symlink: procargs2 names the link, and
	// Exe resolves it, as /proc/<pid>/exe does.
	dir := t.TempDir()
	link := filepath.Join(dir, "sleep-link")
	if err := os.Symlink("/bin/sleep", link); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(link, "30")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	if got, err := (DarwinHost{}).Exe(cmd.Process.Pid); err != nil || got != "/bin/sleep" {
		t.Fatalf("Exe(child through a symlink) = %q %v", got, err)
	}
	// Another user's process (launchd, PID 1): EINVAL, an error.
	if _, err := (DarwinHost{}).Exe(1); err == nil {
		t.Fatal("Exe(1) read another user's process")
	}
	t.Logf("procargs2: self %s; a child via a symlink resolved to /bin/sleep; PID 1 refused", got)
}
