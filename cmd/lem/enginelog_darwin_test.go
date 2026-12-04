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

package main

import (
	"bytes"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestDarwinEngineLogHelper is the child of TestDarwinEngineLogTakesStdio:
// it does what lem engine run does first, then writes to stdout, logs to
// stderr and panics.
func TestDarwinEngineLogHelper(t *testing.T) {
	if os.Getenv("LEM_TEST_ENGINELOG_CHILD") != "1" {
		t.Skip("helper process")
	}
	stop := startEngineLog(os.Stderr)
	defer stop()
	fmt.Println("child: to stdout")
	log.New(os.Stderr, "lem: ", 0).Print("child: to stderr")
	panic("child: planted panic")
}

// With LEM_LOG_FILE set, stdout, stderr and a Go panic all land in the
// file, and nothing reaches the original fds (launchd's /dev/null).
func TestDarwinEngineLogTakesStdio(t *testing.T) {
	path := filepath.Join(t.TempDir(), "engine.log")
	if err := os.WriteFile(path, []byte("earlier run\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestDarwinEngineLogHelper$", "-test.count=1")
	cmd.Env = append(os.Environ(), "LEM_TEST_ENGINELOG_CHILD=1", "LEM_LOG_FILE="+path)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err == nil {
		t.Fatal("the child did not panic")
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"earlier run\n", "child: to stdout", "lem: child: to stderr", "panic: child: planted panic", "goroutine "} {
		if !strings.Contains(string(got), want) {
			t.Errorf("log file lacks %q:\n%s", want, got)
		}
	}
	if strings.Contains(out.String()+errb.String(), "child:") {
		t.Errorf("output escaped the log file: stdout %q, stderr %q", out.String(), errb.String())
	}
	if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode: %v %v", fi.Mode(), err)
	}
	t.Logf("LEM_LOG_FILE: stdout, stderr and a panic landed in the file (%d bytes); nothing on the original fds", len(got))
}

// SECURE (review macos-runtime-1 N4): a log file of another user, even one
// this user may write, is refused and left as it was. The macOS job's
// second user owns it (sudo chown).
func TestSECUREDarwinEngineLogRefusesAnotherUsersFile(t *testing.T) {
	other := os.Getenv("LEM_TEST_FOREIGN_USER")
	if other == "" {
		if os.Getenv("LEM_TEST_REQUIRE_LIVE") == "1" {
			t.Fatal("LEM_TEST_FOREIGN_USER is not set")
		}
		t.Skip("LEM_TEST_FOREIGN_USER is not set")
	}
	path := filepath.Join(t.TempDir(), "engine.log")
	if err := os.WriteFile(path, []byte("theirs\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o666); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("sudo", "-n", "chown", other, path).CombinedOutput(); err != nil {
		t.Fatalf("sudo chown %s: %v %s", other, err, out)
	}
	opens := 0
	l, err := newEngineLog(path, func(*os.File) error { opens++; return nil })
	if err != nil {
		t.Fatal(err)
	}
	if err := l.check(true); err == nil || opens != 0 {
		t.Fatalf("SECURE: opened %s's writable log file (%d opens): %v", other, opens, err)
	} else {
		t.Logf("SECURE: a 0666 log file owned by %s refused: %v", other, err)
	}
	if b, _ := os.ReadFile(path); string(b) != "theirs\n" {
		t.Fatalf("SECURE: the file was written: %q", b)
	}
}
