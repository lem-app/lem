// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build darwin

package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The child of TestDarwinEngineLogTakesStdio.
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

// Nothing may reach the original fds (launchd's /dev/null).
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

// The macOS job's second user owns it (sudo chown).
func TestDarwinEngineLogRefusesAnotherUsersFile(t *testing.T) {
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
		t.Fatalf("opened %s's writable log file (%d opens): %v", other, opens, err)
	} else {
		t.Logf("a 0666 log file owned by %s refused: %v", other, err)
	}
	if b, _ := os.ReadFile(path); string(b) != "theirs\n" {
		t.Fatalf("the file was written: %q", b)
	}
}

// The child of TestDarwinHolderLogsToItsFile: the holder's command, on a socket whose
// directory it refuses, so that it says one line and ends.
func TestDarwinHolderLogHelper(t *testing.T) {
	sock := os.Getenv("LEM_TEST_HOLDERLOG_SOCK")
	if sock == "" {
		t.Skip("helper process")
	}
	os.Exit(run([]string{holderCommand, sock}, strings.NewReader(""), os.Stdout, os.Stderr))
}

// Under launchd the holder's output would go nowhere: it opens the file it is told of, as the
// engine does, and what it says lands there and not on the descriptors it was started with.
func TestDarwinHolderLogsToItsFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "holder.log")
	dir := filepath.Join(t.TempDir(), "run")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestDarwinHolderLogHelper$", "-test.count=1")
	cmd.Env = append(os.Environ(), "LEM_TEST_HOLDERLOG_SOCK="+filepath.Join(dir, "holder.sock"), "LEM_LOG_FILE="+path)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err == nil {
		t.Fatal("the holder ran in a directory open to others")
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(got), "lem pty-holder:") || !strings.Contains(string(got), "open to others") {
		t.Errorf("the holder's log lacks its refusal:\n%s", got)
	}
	if strings.Contains(out.String()+errb.String(), "open to others") {
		t.Errorf("output escaped the log file: stdout %q, stderr %q", out.String(), errb.String())
	}
	if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode: %v %v", fi.Mode(), err)
	}
}

// A test binary's engine asks launchd for nothing: the job it would load is the real one of
// whoever runs the tests.
func TestDarwinHolderSupervisorAsksNoLaunchd(t *testing.T) {
	stateHome(t)
	dir, err := openState()
	if err != nil {
		t.Fatal(err)
	}
	sup := newHolderSupervisor(log.New(io.Discard, "", 0), dir, layoutFrom(environment()), nil)
	if err := sup.Ensure(context.Background()); err == nil || !strings.Contains(err.Error(), "test binary") {
		t.Fatalf("a test binary's supervisor asked launchd: %v", err)
	}
}
