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

// TestDarwinAgentLogHelper is the child of TestDarwinAgentLogTakesStdio:
// it does what lem agent run does first, then writes to stdout, logs to
// stderr and panics.
func TestDarwinAgentLogHelper(t *testing.T) {
	if os.Getenv("LEM_TEST_AGENTLOG_CHILD") != "1" {
		t.Skip("helper process")
	}
	stop := startAgentLog(os.Stderr)
	defer stop()
	fmt.Println("child: to stdout")
	log.New(os.Stderr, "lem: ", 0).Print("child: to stderr")
	panic("child: planted panic")
}

// With LEM_LOG_FILE set, stdout, stderr and a Go panic all land in the
// file, and nothing reaches the original fds (launchd's /dev/null).
func TestDarwinAgentLogTakesStdio(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.log")
	if err := os.WriteFile(path, []byte("earlier run\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestDarwinAgentLogHelper$", "-test.count=1")
	cmd.Env = append(os.Environ(), "LEM_TEST_AGENTLOG_CHILD=1", "LEM_LOG_FILE="+path)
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
