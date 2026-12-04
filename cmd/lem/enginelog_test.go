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

package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// testLog is an engineLog whose redirect writes a marker into the file it
// is handed, the way dup2 would make it the engine's stderr.
func testLog(t *testing.T, max int64) (*engineLog, string, *int) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "engine.log")
	opens := 0
	l, err := newEngineLog(path, func(f *os.File) error {
		opens++
		_, err := f.WriteString("opened\n")
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	l.max = max
	return l, path, &opens
}

func read(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestEngineLogPath(t *testing.T) {
	for _, p := range []string{"", "engine.log", "./engine.log", "/a/../engine.log", "/a//engine.log", "/a/engine.log/"} {
		if _, err := newEngineLog(p, nil); err == nil {
			t.Errorf("accepted %q", p)
		}
	}
	if l, err := newEngineLog("/Users/u/.local/state/lem/engine.log", nil); err != nil || l.max != 8<<20 {
		t.Fatalf("%+v %v", l, err)
	}
}

func TestEngineLogStartAndRotation(t *testing.T) {
	l, path, opens := testLog(t, 16)
	// Start, no file: created 0600 and opened.
	if err := l.check(true); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o600 || *opens != 1 {
		t.Fatalf("created: %v %v, %d opens", fi.Mode(), err, *opens)
	}
	// Hourly, small: the open file is kept.
	if err := l.check(false); err != nil || *opens != 1 {
		t.Fatalf("small file reopened (%d opens): %v", *opens, err)
	}
	// Start again, small: appended, not rotated.
	if err := l.check(true); err != nil || read(t, path) != "opened\nopened\n" {
		t.Fatalf("restart: %q %v", read(t, path), err)
	}
	if _, err := os.Stat(path + ".1"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rotated a small file: %v", err)
	}
	// Past max (16 bytes, now 21): renamed to .1, a new file opened.
	if err := os.WriteFile(path, []byte(strings.Repeat("x", 21)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := l.check(false); err != nil {
		t.Fatal(err)
	}
	if read(t, path+".1") != strings.Repeat("x", 21) || read(t, path) != "opened\n" {
		t.Fatalf("rotation: .1 %q, log %q", read(t, path+".1"), read(t, path))
	}
	// Again: the previous .1 is replaced, never accumulated.
	if err := os.WriteFile(path, []byte(strings.Repeat("y", 30)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := l.check(true); err != nil || read(t, path+".1") != strings.Repeat("y", 30) {
		t.Fatalf("second rotation: %q %v", read(t, path+".1"), err)
	}
	if m, _ := filepath.Glob(path + ".*"); len(m) != 1 {
		t.Fatalf("files: %v", m)
	}
	// Removed under the engine: the hourly check opens a new one.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	n := *opens
	if err := l.check(false); err != nil || *opens != n+1 || read(t, path) != "opened\n" {
		t.Fatalf("removed file: %d opens, %v", *opens, err)
	}
	// A wider mode is narrowed.
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := l.check(true); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(path); fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", fi.Mode())
	}
}

// SECURE (review macos-runtime-1 N4): a log file that is not this user's
// is refused, and nothing is written to it. A real file of another user
// needs root to make; here the required owner is moved instead, and the
// macOS job does it with a real second user (enginelog_darwin_test.go).
func TestSECUREEngineLogRefusesAnotherUsersFile(t *testing.T) {
	l, path, opens := testLog(t, 1<<20)
	if err := os.WriteFile(path, []byte("theirs\n"), 0o666); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	l.uid = os.Geteuid() + 1
	if err := l.check(true); err == nil || *opens != 0 {
		t.Fatalf("SECURE: opened a file owned by uid %d as uid %d (%d opens): %v", os.Geteuid(), l.uid, *opens, err)
	}
	if read(t, path) != "theirs\n" {
		t.Fatalf("SECURE: the other user's file was written: %q", read(t, path))
	}
	if fi, _ := os.Stat(path); fi.Mode() != before.Mode() {
		t.Fatalf("the other user's file mode was changed: %v to %v", before.Mode(), fi.Mode())
	}
	l.uid = os.Geteuid()
	if err := l.check(true); err != nil || *opens != 1 {
		t.Fatalf("own file: %v", err)
	}
}

// Nothing at the path is followed or blocked on: a symlink and a FIFO are
// refused, and neither the symlink's target nor .1 is touched.
func TestEngineLogRefusesNonRegular(t *testing.T) {
	l, path, opens := testLog(t, 4)
	target := filepath.Join(filepath.Dir(path), "elsewhere")
	if err := os.WriteFile(target, []byte(strings.Repeat("t", 100)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
	for _, start := range []bool{true, false} {
		if err := l.check(start); err == nil && start {
			t.Fatal("opened through a symlink")
		}
	}
	if read(t, target) != strings.Repeat("t", 100) || *opens != 0 {
		t.Fatalf("symlink target written (%d opens)", *opens)
	}
	if _, err := os.Lstat(path + ".1"); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a symlink was rotated")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- l.check(true) }()
	select {
	case err := <-done:
		if err == nil || *opens != 0 {
			t.Fatalf("opened a FIFO: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("blocked opening a FIFO")
	}
}

// The hourly check reports what fails (here: the file is gone and its
// directory refuses a new one) and stops with its context.
func TestEngineLogRunReportsAndStops(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root creates through any mode")
	}
	l, path, _ := testLog(t, 4)
	dir := filepath.Dir(path)
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	ctx, cancel := context.WithCancel(context.Background())
	got := make(chan error, 1)
	done := make(chan struct{})
	go func() {
		l.run(ctx, 10*time.Millisecond, func(err error) {
			select {
			case got <- err:
			default:
			}
		})
		close(done)
	}()
	select {
	case err := <-got:
		if !errors.Is(err, os.ErrPermission) {
			t.Fatalf("report: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no report for a log that cannot be created")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("run did not stop with its context")
	}
}
