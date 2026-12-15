// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/install"
)

// The holder's command is the engine's to run: not in the usage text, and it refuses a socket
// in a directory that is not the user's alone before it listens.
func TestHolderCommand(t *testing.T) {
	stateHome(t)
	if strings.Contains(usage, holderCommand) {
		t.Error("the usage text names the holder's command")
	}
	if code, _, stderr := lem(t, holderCommand, "a", "b"); code != 2 || !strings.Contains(stderr, "lem pty-holder [SOCKET]") {
		t.Errorf("two arguments: exit %d, %q", code, stderr)
	}
	dir := filepath.Join(t.TempDir(), "run")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "holder.sock")
	if code, _, stderr := lem(t, holderCommand, sock); code != 1 || !strings.Contains(stderr, "open to others") {
		t.Errorf("a socket in a directory of mode 0755: exit %d, %q", code, stderr)
	}
	if _, err := os.Lstat(sock); err == nil {
		t.Error("a socket was made in a directory of mode 0755")
	}
}

// The installer stops and removes the holder by names of its own, since it must do so for
// either platform from one build: they are the engine's names, or uninstall would leave a
// holder running.
func TestInstallerKnowsTheHoldersNames(t *testing.T) {
	home := stateHome(t)
	rt, err := os.MkdirTemp("", "lemrt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(rt) })
	t.Setenv("XDG_RUNTIME_DIR", rt)
	l := layoutFrom(environment())
	if got, want := l.HolderSock(), ptyholder.DefaultSocket(filepath.Dir(home)); got != want || got == "" {
		t.Errorf("the installer looks for the holder's socket at %q, the holder listens at %q", got, want)
	}
	linux, darwin := install.Layout{Home: "/h", RuntimeDir: "/rt"}, install.Layout{Home: "/h", OS: "darwin"}
	if got := linux.HolderStopCommand(); got != "systemctl --user stop "+ptyholder.SystemdUnit+".service" {
		t.Errorf("linux: %q", got)
	}
	if got := darwin.HolderStopCommand(); got != "launchctl bootout gui/$(id -u)/"+ptyholder.LaunchdLabel {
		t.Errorf("darwin: %q", got)
	}
	if got := darwin.HolderSock(); got != "/h/.local/lib/lem/run/holder/holder.sock" {
		t.Errorf("darwin: socket %q", got)
	}
}

// The variable that names the holder's log is the holder's alone: no shell it starts has it.
func TestHolderCommandKeepsItsLogVariableFromItsShells(t *testing.T) {
	stateHome(t)
	t.Setenv(ptyholder.LogFileEnv, filepath.Join(t.TempDir(), "holder.log"))
	dir := filepath.Join(t.TempDir(), "run")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	// It ends at once, on a directory it refuses, and has by then set up what a holder that
	// runs would have.
	if code, _, _ := lem(t, holderCommand, filepath.Join(dir, "holder.sock")); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if v, ok := os.LookupEnv(ptyholder.LogFileEnv); ok {
		t.Errorf("%s=%q is still in the holder's environment", ptyholder.LogFileEnv, v)
	}
}

// A holder as lem status finds it: one that says what the test tells it to.
func fakeHolder(t *testing.T, sock string, answer []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(sock), 0o700); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sock, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_, _ = io.ReadFull(c, make([]byte, 5))
			_, _ = c.Write(answer)
			_ = c.Close()
		}
	}()
}

func holderFrame(typ byte, v any) []byte {
	b, _ := json.Marshal(v)
	f := append([]byte{typ, 0, 0, 0, 0}, b...)
	binary.BigEndian.PutUint32(f[1:], uint32(len(b)))
	return f
}

// lem status asks the holder's socket itself, and for each thing it can find says what it
// means for terminals and what the person can do.
func TestStatusReportsTheHolder(t *testing.T) {
	stateHome(t)
	rt, err := os.MkdirTemp("", "lemrt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(rt) })
	t.Setenv("XDG_RUNTIME_DIR", rt)
	dir, err := openState()
	if err != nil {
		t.Fatal(err)
	}
	l := layoutFrom(environment())
	if installOS != "" {
		t.Skip("the fake holder is placed where a Linux holder listens")
	}
	report := func() string { return strings.Join(holderReport(dir, l), "\n") }

	if got := report(); !strings.Contains(got, "terminal holder: not running") || !strings.Contains(got, "the engine is not running") {
		t.Errorf("no holder, no engine:\n%s", got)
	}
	// The engine's own word, while that engine runs.
	b, _ := json.Marshal(holderStatus{PID: os.Getpid(), Phase: "down", Error: "holder: not started: systemd --user is not running", Starts: 3})
	if err := dir.WriteFile(holderStatusFile, b); err != nil {
		t.Fatal(err)
	}
	if got := report(); !strings.Contains(got, "could not start it: holder: not started: systemd --user is not running") || !strings.Contains(got, "asked for it 3 time(s)") {
		t.Errorf("no holder, an engine that tried:\n%s", got)
	}

	sock := l.HolderSock()
	fakeHolder(t, sock, holderFrame(33, map[string]any{"code": "version", "msg": "this holder speaks version 9", "v": 9}))
	got := report()
	for _, want := range []string{"from another version of Lem (it speaks protocol 9", "Its terminals keep running",
		"Lem never ends it by itself", "systemctl --user stop lem-pty-holder.service"} {
		if !strings.Contains(got, want) {
			t.Errorf("a holder of another version: the report lacks %q:\n%s", want, got)
		}
	}
	if code, out, _ := lem(t, "status"); code != 1 || !strings.Contains(out, "from another version of Lem") {
		t.Errorf("lem status: exit %d\n%s", code, out)
	}
}

func TestStatusReportsAHolderThatAnswers(t *testing.T) {
	stateHome(t)
	rt, err := os.MkdirTemp("", "lemrt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(rt) })
	t.Setenv("XDG_RUNTIME_DIR", rt)
	dir, err := openState()
	if err != nil {
		t.Fatal(err)
	}
	l := layoutFrom(environment())
	if installOS != "" {
		t.Skip("the fake holder is placed where a Linux holder listens")
	}
	fakeHolder(t, l.HolderSock(), holderFrame(32, ptyholder.Info{V: ptyholder.Version, PID: 4711, Start: 1, Emulator: true}))
	if got := strings.Join(holderReport(dir, l), "\n"); got != "terminal holder: answers, pid 4711" {
		t.Errorf("report:\n%s", got)
	}
	// Without XDG_RUNTIME_DIR no holder can be reached or started, and status says so.
	t.Setenv("XDG_RUNTIME_DIR", "")
	if got := strings.Join(holderReport(dir, layoutFrom(environment())), "\n"); !strings.Contains(got, "XDG_RUNTIME_DIR is not set") {
		t.Errorf("no runtime directory:\n%s", got)
	}
}

// The engine's supervisor in a test binary never reaches a real service manager, and what it
// learns is written where lem status reads it.
func TestEngineRecordsWhatItKnowsOfTheHolder(t *testing.T) {
	stateHome(t)
	rt, err := os.MkdirTemp("", "lemrt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(rt) })
	if err := os.MkdirAll(filepath.Join(rt, "systemd"), 0o700); err != nil {
		t.Fatal(err)
	}
	if installOS != "" {
		t.Skip("the user manager's socket is a Linux one")
	}
	um, err := net.Listen("unix", filepath.Join(rt, "systemd", "private"))
	if err != nil {
		t.Fatal(err)
	}
	defer um.Close()
	t.Setenv("XDG_RUNTIME_DIR", rt)
	dir, err := openState()
	if err != nil {
		t.Fatal(err)
	}
	var logged bytes.Buffer
	sup, err := newHolderSupervisor(log.New(&logged, "", 0), dir, layoutFrom(environment()), []string{"--x"})
	if err != nil {
		t.Fatal(err)
	}
	if err := sup.Ensure(context.Background()); err == nil || !strings.Contains(err.Error(), "test binary") {
		t.Fatalf("a test binary's supervisor asked the service manager: %v", err)
	}
	b, err := dir.ReadFile(holderStatusFile, 16<<10)
	var hs holderStatus
	if err != nil || json.Unmarshal(b, &hs) != nil || hs.PID != os.Getpid() || hs.Phase != "down" || hs.Starts != 1 || !strings.Contains(hs.Error, "not started") {
		t.Errorf("holder.json: %s, %v", b, err)
	}
	if !strings.Contains(logged.String(), "no holder answers") {
		t.Errorf("the engine's log: %q", logged.String())
	}

	// What the service manager is asked to run: this binary's holder command, the extra
	// arguments, and the socket last.
	var argv []string
	holderRun = func(_ context.Context, a []string) ([]byte, int, error) {
		argv = a
		return []byte("no"), 1, nil
	}
	defer func() { holderRun = nil }()
	sup, err = newHolderSupervisor(log.New(io.Discard, "", 0), dir, layoutFrom(environment()), []string{"--x"})
	if err != nil {
		t.Fatal(err)
	}
	_ = sup.Ensure(context.Background())
	self, _ := os.Executable()
	want := []string{self, holderCommand, "--x", filepath.Join(rt, "lem-holder", "holder.sock")}
	if len(argv) < 4 || !slices.Equal(argv[len(argv)-4:], want) {
		t.Errorf("asked to run %q, want it to end with %q", argv, want)
	}
}
