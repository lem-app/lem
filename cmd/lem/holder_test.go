// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/screen"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/protocol"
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
	// What the engine puts before the socket is read by the command itself, and anything it
	// does not know ends the holder before it holds a terminal.
	for _, bad := range [][]string{{"--x", "/tmp/s"}, {"--terminal-memory=many", "/tmp/s"}, {"--terminal-memory=0"}} {
		if code, _, stderr := lem(t, append([]string{holderCommand}, bad...)...); code != 2 || !strings.Contains(stderr, "lem pty-holder: ") {
			t.Errorf("%q: exit %d, %q", bad, code, stderr)
		}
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
	if runtime.GOOS == "darwin" {
		// There the command moves its own output into the file named, and this test's with
		// it: the Mac's holder log is shown from a process of its own.
		t.Skip("the holder's log takes the process's output on macOS")
	}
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
			// The whole hello: closing with part of it unread resets the connection.
			_, _ = c.Read(make([]byte, 4096))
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
	// The engine's word counts while that engine runs. Another process that has since come
	// by the PID is not it: the engine is the one its own status names.
	b, _ := json.Marshal(holderStatus{PID: os.Getpid(), Phase: "down", Error: "holder: not started: systemd --user is not running", Starts: 3})
	if err := dir.WriteFile(holderStatusFile, b); err != nil {
		t.Fatal(err)
	}
	if got := report(); strings.Contains(got, "systemd --user is not running") || !strings.Contains(got, "the engine is not running") {
		t.Errorf("a holder.json whose PID is a process that is not the engine:\n%s", got)
	}
	if err := dir.SaveStatus(devstate.Status{PID: os.Getpid()}); err != nil {
		t.Fatal(err)
	}
	if got := report(); !strings.Contains(got, "Lem Engine's last look: holder: not started: systemd --user is not running") || !strings.Contains(got, "asked for it 3 time(s)") {
		t.Errorf("no holder, an engine that tried:\n%s", got)
	}

	sock := l.HolderSock()
	// A holder that is there and says nothing, as a stopped one: it runs, and is not called
	// gone, whatever the engine last wrote.
	if err := os.Mkdir(filepath.Dir(sock), 0o700); err != nil {
		t.Fatal(err)
	}
	silent, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sock, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := report(); !strings.Contains(got, "terminal holder: running, and it did not answer") || strings.Contains(got, "terminal holder: not running") {
		t.Errorf("a holder that does not answer:\n%s", got)
	}
	silent.Close()
	_ = os.Remove(sock)
	_ = os.Remove(filepath.Dir(sock))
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
	fakeHolder(t, l.HolderSock(), holderFrame(32, ptyholder.Info{V: ptyholder.Version, PID: 4711, Start: 1, Emulator: true, Colours: true, Rows: 1 << ptyholder.RowsVersion, Folders: true, Fronts: true}))
	if got := strings.Join(holderReport(dir, l), "\n"); got != "terminal holder: answers, pid 4711" {
		t.Errorf("report:\n%s", got)
	}
	// Without XDG_RUNTIME_DIR this shell cannot look; the engine's session may have one.
	t.Setenv("XDG_RUNTIME_DIR", "")
	if got := strings.Join(holderReport(dir, layoutFrom(environment())), "\n"); !strings.Contains(got, "cannot tell from this shell") || strings.Contains(got, "cannot run") {
		t.Errorf("no runtime directory:\n%s", got)
	}
}

// A holder that an update left running and that lacks what this version would use: lem status
// gives the platform's command that ends it and says what that costs. Nothing is added for one
// that lacks nothing, or that does not answer.
func TestStatusSaysHowToUpdateAnOlderHolder(t *testing.T) {
	if installOS != "" {
		t.Skip("the socket's path is too long under a Mac's temporary directory")
	}
	level := ptyholder.Info{V: ptyholder.Version, PID: 4711, Start: 1, Emulator: true, Colours: true, Rows: 1 << ptyholder.RowsVersion, Folders: true, Fronts: true}
	older := level
	older.Folders = false
	stateHome(t)
	dir, err := openState()
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []struct{ os, stop string }{
		{"", "systemctl --user stop lem-pty-holder.service"},
		{"darwin", "launchctl bootout gui/$(id -u)/gg.lem.holder"},
	} {
		home, err := os.MkdirTemp("", "lemh")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.RemoveAll(home) })
		l := install.Layout{Home: home, RuntimeDir: home, OS: p.os}
		report := func() string { return strings.Join(holderReport(dir, l), "\n") }
		if got := report(); !strings.Contains(got, "terminal holder: not running") || strings.Contains(got, p.stop) {
			t.Errorf("%q, no holder:\n%s", p.os, got)
		}
		const answers = "terminal holder: answers, pid 4711"
		fakeHolder(t, l.HolderSock(), holderFrame(32, level))
		if got := report(); got != answers {
			t.Errorf("%q, a holder that lacks nothing:\n%s", p.os, got)
		}
		_ = os.Remove(l.HolderSock())
		fakeHolder(t, l.HolderSock(), holderFrame(32, older))
		want := answers + "\n  It is older than this version of Lem. Stopping it closes the terminals open on this machine, and Lem Engine then starts the new one by itself: " + p.stop
		if got := report(); got != want {
			t.Errorf("%q, an older holder:\n%s\nwant\n%s", p.os, got, want)
		}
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
	lim := screen.Limits{Terminal: 16 << 20, Machine: 512 << 20}
	sup := newHolderSupervisor(log.New(&logged, "", 0), dir, layoutFrom(environment()), ptyholder.LimitArgs(lim))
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

	// What the service manager is asked to run: this binary's holder command, the bounds,
	// and the socket last.
	var argv []string
	holderRun = func(_ context.Context, a []string) ([]byte, int, error) {
		argv = a
		return []byte("no"), 1, nil
	}
	defer func() { holderRun = nil }()
	sup = newHolderSupervisor(log.New(io.Discard, "", 0), dir, layoutFrom(environment()), ptyholder.LimitArgs(lim))
	_ = sup.Ensure(context.Background())
	self, _ := os.Executable()
	sock := filepath.Join(rt, "lem-holder", "holder.sock")
	want := []string{self, holderCommand, "--terminal-memory=16777216", "--machine-memory=536870912", sock}
	if len(argv) < len(want) || !slices.Equal(argv[len(argv)-len(want):], want) {
		t.Fatalf("asked to run %q, want it to end with %q", argv, want)
	}
	// The command that is started takes exactly that: its own parsing leaves the socket and
	// nothing else, and the holder gets as far as the socket's directory, which this test
	// has made one it refuses.
	got, rest, err := ptyholder.ParseArgs(argv[len(argv)-3:])
	if err != nil || got != lim || !slices.Equal(rest, []string{sock}) {
		t.Errorf("the holder's own reading of them: %+v, %q, %v", got, rest, err)
	}
	if err := os.Mkdir(filepath.Dir(sock), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Dir(sock), 0o755); err != nil {
		t.Fatal(err)
	}
	if code, _, stderr := lem(t, argv[len(argv)-4:]...); code != 1 || !strings.Contains(stderr, "open to others") {
		t.Errorf("lem %q: exit %d, %q", argv[len(argv)-4:], code, stderr)
	}
}

// An engine that cannot learn its own path starts no holder and says why; it is an engine
// all the same.
func TestEngineWithoutItsOwnPathStillRuns(t *testing.T) {
	stateHome(t)
	if installOS != "" {
		t.Skip("the holder's socket is placed as on Linux")
	}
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
	executable = func() (string, error) { return "", errors.New("no such link") }
	defer func() { executable = os.Executable }()
	asked := 0
	holderRun = func(context.Context, []string) ([]byte, int, error) { asked++; return nil, 0, nil }
	defer func() { holderRun = nil }()
	var logged bytes.Buffer
	sup := newHolderSupervisor(log.New(&logged, "", 0), dir, layoutFrom(environment()), nil)
	if sup == nil || !strings.Contains(logged.String(), "no holder can be started: no such link") {
		t.Fatalf("supervisor %v, log %q", sup, logged.String())
	}
	if err := sup.Ensure(context.Background()); err == nil || asked != 0 {
		t.Errorf("ensure: %v, the service manager asked %d times", err, asked)
	}
	if st := sup.State(); st.Phase != ptyholder.PhaseDown || !strings.Contains(st.Err, "absolute") {
		t.Errorf("state %+v", st)
	}
}

// The engine's own wiring: its resource side has a holder started with the terminals' bounds,
// and has terminals once it answers.
func TestEngineHasItsHolderStartedForTerminals(t *testing.T) {
	stateHome(t)
	if installOS != "" {
		t.Skip("the user manager's socket is a Linux one")
	}
	rt, err := os.MkdirTemp("", "lemrt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(rt) })
	if err := os.MkdirAll(filepath.Join(rt, "systemd"), 0o700); err != nil {
		t.Fatal(err)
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
	sock := filepath.Join(rt, "lem-holder", "holder.sock")
	asked := make(chan []string, 8)
	defer func() { holderRun = nil }()
	holderRun = func(_ context.Context, a []string) ([]byte, int, error) {
		fakeHolder(t, sock, holderFrame(32, ptyholder.Info{V: ptyholder.Version, PID: 4711, Start: 1, Emulator: true}))
		asked <- a
		return nil, 0, nil
	}
	store, opened, err := state.Open(dir.Path(), true, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	labelsKey, err := dir.LabelsKey()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	m, closeResources, err := openResources(ctx, log.New(io.Discard, "", 0), dir, resources.Config{
		LabelsKey: labelsKey,
		MachineID: "m_test", Owner: protocol.Principal{Issuer: "https://cp.example", Subject: "u_owner", Tenant: "t_1"},
		CPNow: func() (time.Time, bool) { return time.Now(), true },
		Store: store, Opened: opened, Journal: state.OpenJournal(dir.Path()), EngineUID: uint32(os.Getuid()),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeResources()
	defer cancel()
	select {
	case a := <-asked:
		want := []string{holderCommand, "--terminal-memory=16777216", "--machine-memory=536870912", sock}
		if len(a) < len(want) || !slices.Equal(a[len(a)-len(want):], want) {
			t.Errorf("asked to run %q, want it to end with %q", a, want)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the engine asked for no holder")
	}
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		c := m.Hello(ctx).Capabilities[0]
		if c.Provider == "holder" && c.Available {
			break
		}
		if time.Now().After(end) {
			t.Fatalf("the resource side does not have the holder that answers: %+v", c)
		}
	}
}

// A holder an update left running from an older release answers and lacks what this engine
// would use: holder.json names it, so lem update can say the holder wants a restart.
func TestEngineRecordsWhatTheHolderLacks(t *testing.T) {
	stateHome(t)
	rt, err := os.MkdirTemp("", "lemrt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(rt) })
	t.Setenv("XDG_RUNTIME_DIR", rt)
	if installOS != "" {
		t.Skip("the fake holder is placed where a Linux holder listens")
	}
	dir, err := openState()
	if err != nil {
		t.Fatal(err)
	}
	l := layoutFrom(environment())
	for _, c := range []struct {
		info ptyholder.Info
		want []string
	}{
		{ptyholder.Info{V: ptyholder.Version, PID: 4711, Start: 1, Emulator: true, Colours: true, Rows: 1 << ptyholder.RowsVersion}, []string{"folders", "fronts"}},
		{ptyholder.Info{V: ptyholder.Version, PID: 4712, Start: 1, Emulator: true, Colours: true, Rows: 1 << ptyholder.RowsVersion, Folders: true}, []string{"fronts"}},
		{ptyholder.Info{V: ptyholder.Version, PID: 4713, Start: 1, Emulator: true, Colours: true, Rows: 1 << ptyholder.RowsVersion, Folders: true, Fronts: true}, nil},
	} {
		_ = os.Remove(l.HolderSock())
		fakeHolder(t, l.HolderSock(), holderFrame(32, c.info))
		sup := newHolderSupervisor(log.New(io.Discard, "", 0), dir, l, nil)
		if err := sup.Ensure(context.Background()); err != nil {
			t.Fatalf("a holder that answers: %v", err)
		}
		b, err := dir.ReadFile(holderStatusFile, 16<<10)
		var hs holderStatus
		if err != nil || json.Unmarshal(b, &hs) != nil || hs.Phase != "answers" || hs.Holder != c.info.PID || !slices.Equal(hs.Lacks, c.want) {
			t.Errorf("holder.json: %s, %v; want lacks %q", b, err, c.want)
		}
	}
}
