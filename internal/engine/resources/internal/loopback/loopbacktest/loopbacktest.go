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

// Package loopbacktest gives tests that scan the live listener tables a
// view of them that holds the test process's own sockets only.
//
// app.discover sends GET / to every listener of the engine's user that the
// tables list (loopback/title.go), and /proc/net/tcp is the whole network
// namespace's. Under `go test ./...` every package's test binary runs as the
// same user in one container, so a live scan with titles reached every
// other package's test servers: a fake control plane took the GET for a
// report with a bad signature, the installer's plain-HTTP server counted a
// plain request. The scan in turn spent its deadline on their listeners and
// could cut its own past MaxDiscovered. A test scans OwnProc instead: the
// same kernel rows, filtered to this process's sockets.
package loopbacktest

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

// OwnProc returns a proc root for loopback.Discover and the dial guard:
// net/tcp and net/tcp6 hold the live tables' header and the rows of the
// sockets this process holds when it is called (so call it once the test's
// listeners exist), and <pid> links to this process's /proc/<pid>, so its
// process name and fd table are the live ones. No other process is in it.
// On darwin, whose tables come from the kernel's pcblist rather than a
// directory, it is "/proc": the live tables, unfiltered.
func OwnProc(t testing.TB) string {
	t.Helper()
	if runtime.GOOS == "darwin" {
		return "/proc"
	}
	pid := strconv.Itoa(os.Getpid())
	fdDir := filepath.Join("/proc", pid, "fd")
	ents, err := os.ReadDir(fdDir)
	if err != nil {
		t.Fatal(err)
	}
	inodes := map[string]bool{}
	for _, e := range ents {
		l, err := os.Readlink(filepath.Join(fdDir, e.Name()))
		if err != nil {
			continue // closed since the listing
		}
		if ino, ok := strings.CutPrefix(l, "socket:["); ok {
			inodes[strings.TrimSuffix(ino, "]")] = true
		}
	}
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "net"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"tcp", "tcp6"} {
		b, err := os.ReadFile(filepath.Join("/proc/net", name))
		if name == "tcp6" && errors.Is(err, fs.ErrNotExist) {
			continue // IPv6 disabled: no table, as ReadTables allows
		}
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSuffix(string(b), "\n"), "\n")
		out := []string{lines[0]} // the header
		for _, l := range lines[1:] {
			// The tenth field is the socket's inode.
			if f := strings.Fields(l); len(f) > 9 && inodes[f[9]] {
				out = append(out, l)
			}
		}
		if err := os.WriteFile(filepath.Join(root, "net", name), []byte(strings.Join(out, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join("/proc", pid), filepath.Join(root, pid)); err != nil {
		t.Fatal(err)
	}
	return root
}
