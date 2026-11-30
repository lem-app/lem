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
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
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

// Ancestry (ADR-0008 §6.1, P2.3), live: this process's parent first, and
// Detached true only for a process that called setsid and has no pipe on
// fds 0-2 (children of this test binary, in three shapes).
func TestDarwinHostAncestry(t *testing.T) {
	if res := os.Getenv("LEM_TEST_ANCESTRY_CHILD"); res != "" {
		pids, err := DarwinHost{}.Ancestors()
		line := fmt.Sprintf("detached=%v parent=%v err=%v\n", DarwinHost{}.Detached(), len(pids) > 0 && pids[0] == os.Getppid(), err)
		if werr := os.WriteFile(res, []byte(line), 0o600); werr != nil {
			t.Fatal(werr)
		}
		return
	}
	pids, err := DarwinHost{}.Ancestors()
	if err != nil || len(pids) == 0 || pids[0] != os.Getppid() {
		t.Fatalf("Ancestors() = %v %v; parent %d", pids, err, os.Getppid())
	}
	for _, p := range pids {
		if p <= 1 {
			t.Fatalf("Ancestors() includes %d: %v", p, pids)
		}
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		setsid, pipe, want bool
	}{
		{true, false, true},   // the re-run: setsid, /dev/null in, a file out
		{true, true, false},   // setsid, but its stdout a pipe (N1): not outside
		{false, false, false}, // a plain child
	} {
		res := filepath.Join(t.TempDir(), "result")
		cmd := exec.Command(self, "-test.run=^TestDarwinHostAncestry$", "-test.count=1")
		cmd.Env = append(os.Environ(), "LEM_TEST_ANCESTRY_CHILD="+res)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: c.setsid}
		var err error
		if c.pipe {
			_, err = cmd.Output()
		} else {
			f, ferr := os.Create(filepath.Join(t.TempDir(), "out"))
			if ferr != nil {
				t.Fatal(ferr)
			}
			cmd.Stdout, cmd.Stderr = f, f
			err = cmd.Run()
			f.Close()
		}
		out, _ := os.ReadFile(res)
		want := fmt.Sprintf("detached=%v parent=true err=<nil>", c.want)
		if err != nil || !strings.Contains(string(out), want) {
			t.Fatalf("child (setsid %v, stdout a pipe %v): %v; want %q in %q", c.setsid, c.pipe, err, want, out)
		}
	}
	t.Logf("kern.proc: %d ancestors; a setsid child without pipes is detached; with a pipe, or without setsid, it is not", len(pids))
}
