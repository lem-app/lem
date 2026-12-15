// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build darwin

package resources

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// The holder on a live macOS kernel: its terminal, its exit status, and who the kernel says
// is at the other end of its socket. Here because the macOS job runs this package's Darwin
// tests by name; the holder's own tests run on Linux.

// A screen that keeps nothing: every offset is between sequences and a snapshot is empty,
// which is not the same as none.
type darwinScreen struct{ n uint64 }

func (s *darwinScreen) Write(p []byte) ([]byte, uint64) { s.n += uint64(len(p)); return p, s.n }
func (s *darwinScreen) Snapshot() []byte                { return []byte{} }
func (s *darwinScreen) Resize(uint16, uint16) error     { return nil }
func (s *darwinScreen) Fault() error                    { return nil }
func (s *darwinScreen) Effects() screen.Effects         { return screen.Effects{} }
func (s *darwinScreen) Memory() uint64                  { return 0 }
func (s *darwinScreen) Close()                          {}

func TestDarwinHolderTerminalAndPeer(t *testing.T) {
	// Short: a socket's path is limited to 104 bytes, and TMPDIR's is long.
	root, err := os.MkdirTemp("/tmp", "lh")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	home := filepath.Join(root, "home")
	if err := os.Mkdir(home, 0o700); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(root, "run", "holder.sock")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	served := make(chan error, 1)
	var logMu sync.Mutex
	var holderLog bytes.Buffer
	go func() {
		served <- ptyholder.Serve(ctx, ptyholder.Config{Socket: sock, Env: []string{"PATH=/usr/bin:/bin", "HOME=" + home, "PS1=$ "},
			User:      hostuser.Account{UID: uint32(os.Getuid()), Home: home, Shell: "/bin/sh"},
			NewScreen: func(uint16, uint16) (ptyholder.Screen, error) { return &darwinScreen{}, nil },
			Logf: func(format string, args ...any) {
				logMu.Lock()
				defer logMu.Unlock()
				fmt.Fprintf(&holderLog, format+"\n", args...)
			}})
	}()
	c := &ptyholder.Client{Socket: sock}
	for {
		if _, err := c.Hello(ctx); err == nil {
			break
		}
		select {
		case err := <-served:
			t.Fatalf("the holder ended: %v", err)
		case <-time.After(50 * time.Millisecond):
		}
	}
	if fi, err := os.Stat(filepath.Dir(sock)); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("the socket's directory: %v, %v", fi, err)
	}

	id := resource.NewID(resource.PrefixTerminal, time.Now())
	if _, ti, err := c.Create(ctx, id, "", 80, 24); err != nil || !ti.Running {
		t.Fatalf("create: %+v, %v", ti, err)
	}
	ty, err := c.Type(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	defer ty.Close()
	_ = ty.SetReadDeadline(time.Now().Add(90 * time.Second))
	var shown bytes.Buffer
	var exit *ptyholder.Event
	until := func(mark string) {
		t.Helper()
		for !strings.Contains(shown.String(), mark) {
			ev, err := ty.Next()
			if err != nil {
				t.Fatalf("waiting for %q: %v; shown so far: %q", mark, err, shown.String())
			}
			switch ev.Kind {
			case ptyholder.EventOutput:
				shown.Write(ev.Data)
			case ptyholder.EventExit:
				exit = &ev
				return
			}
		}
	}
	// What the terminal prints before a subscriber's first snapshot is cut is in the snapshot,
	// which this screen leaves empty: nothing is typed before it has arrived.
	joined := func() {
		t.Helper()
		for {
			ev, err := ty.Next()
			if err != nil {
				t.Fatalf("waiting for the first snapshot: %v", err)
			}
			if ev.Kind == ptyholder.EventSnapshot {
				return
			}
		}
	}
	joined()
	// A mark has underscores about it: a host's name, which the prompt shows, has none, and
	// could hold any two letters and digits.
	say := func(command, mark string) {
		t.Helper()
		if err := ty.Input([]byte(command + "\n")); err != nil {
			t.Fatal(err)
		}
		until(mark)
	}
	// The shell's own $PWD keeps the name it was given; /tmp is a link on macOS.
	say(`echo "size=$(stty size)" "tty=$(tty)" "cwd=$(pwd -P)" _a$((1))_`, "_a1_")
	resolved, _ := filepath.EvalSymlinks(home)
	for _, want := range []string{"size=24 80", "tty=/dev/ttys", "cwd=" + resolved} {
		if !strings.Contains(shown.String(), want) {
			t.Errorf("the shell did not say %q: %q", want, shown.String())
		}
	}
	if err := ty.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	say(`sleep 0.3; echo "size=$(stty size)" _b$((1))_`, "_b1_")
	if !strings.Contains(shown.String(), "size=30 100") {
		t.Errorf("after the resize: %q", shown.String())
	}
	// Whether a shell goes on with the rest of a list after an interrupted command differs
	// between shells, so the command stands alone and its status is asked for after it.
	// The job says when it is there: a signal sent before the shell has started it would
	// reach the shell instead.
	say(`sh -c 'echo _in$((1))_; exec sleep 600'`, "_in1_")
	if err := ty.Signal("INT"); err != nil {
		t.Fatal(err)
	}
	say(`echo "rc=$?" _c$((1))_`, "_c1_")
	if !strings.Contains(shown.String(), "rc=130 _c1_") {
		t.Errorf("the foreground job was not interrupted: %q", shown.String())
	}
	if err := ty.Input([]byte("exit 7\n")); err != nil {
		t.Fatal(err)
	}
	until("\x00never")
	if exit == nil || exit.ExitCode == nil || *exit.ExitCode != 7 {
		t.Fatalf("the exit: %+v", exit)
	}
	if _, ti, err := c.Status(ctx, id); err != nil || ti.Running || ti.ExitCode == nil || *ti.ExitCode != 7 {
		t.Errorf("status after the exit: %+v, %v", ti, err)
	}

	// Closing a terminal ends its whole session: a job in the background, in a process group
	// of its own and ignoring the hangup, goes with the shell.
	id2 := resource.NewID(resource.PrefixTerminal, time.Now())
	if _, ti, err := c.Create(ctx, id2, "", 80, 24); err != nil || !ti.Running {
		t.Fatalf("create: %+v, %v", ti, err)
	}
	ty2, err := c.Type(ctx, id2)
	if err != nil {
		t.Fatal(err)
	}
	defer ty2.Close()
	_ = ty2.SetReadDeadline(time.Now().Add(90 * time.Second))
	ty, exit = ty2, nil
	shown.Reset()
	joined()
	// No quote after the "!": the system's shell would take the two for a history reference.
	say(`set -m; trap '' HUP; sleep 600 & echo job=$! _d$((1))_`, "_d1_")
	m := regexp.MustCompile(`job=(\d+) _d1_`).FindStringSubmatch(shown.String())
	if m == nil {
		t.Fatalf("the background job: %q", shown.String())
	}
	job, _ := strconv.Atoi(m[1])
	if err := syscall.Kill(job, 0); err != nil {
		t.Fatalf("the background job %d before the close: %v", job, err)
	}
	if err := c.Close(ctx, id2); err != nil {
		t.Fatal(err)
	}
	gone := false
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline) && !gone; time.Sleep(50 * time.Millisecond) {
		gone = syscall.Kill(job, 0) != nil
	}
	if !gone {
		t.Errorf("a job that ignores the hangup outlived its terminal (pid %d)", job)
		_ = syscall.Kill(job, syscall.SIGKILL)
	}

	// Another user, let in as far as the socket by modes opened after the holder checked
	// them: only the kernel's word on the peer is left to refuse it.
	other := os.Getenv("LEM_TEST_FOREIGN_USER")
	if other == "" {
		if os.Getenv("LEM_TEST_REQUIRE_LIVE") == "1" {
			t.Fatal("LEM_TEST_FOREIGN_USER is not set")
		}
		t.Skip("LEM_TEST_FOREIGN_USER is not set")
	}
	for _, p := range []string{root, filepath.Dir(sock)} {
		if err := os.Chmod(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(sock, 0o666); err != nil {
		t.Fatal(err)
	}
	hello := fmt.Sprintf(`{"v":%d,"role":"control"}`, ptyholder.Version)
	// The hello as the protocol frames it: a type byte, a four-byte length, the message.
	send := fmt.Sprintf(`printf '\001\000\000\000\%03o%%s' '%s'`, len(hello), hello)
	// What nc says of a connection closed under it is not counted: the holder closes on the
	// other user before it reads, so nc's write may fail, and that too is the refusal.
	answer := func(as string) string {
		out, err := exec.CommandContext(ctx, "/bin/sh", "-c", send+" | "+as+" /usr/bin/nc -w 3 -U "+sock+" 2>/dev/null | wc -c").CombinedOutput()
		if err != nil {
			t.Fatalf("the probe %s: %v: %s", as, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	if n := answer(""); n == "0" {
		t.Fatalf("the holder did not answer its own user through nc: the probe shows nothing")
	}
	if n := answer("sudo -n -u " + other); n != "0" {
		t.Errorf("the holder sent %s bytes to a peer of another uid", n)
	}
	uid, err := exec.CommandContext(ctx, "/usr/bin/id", "-u", other).Output()
	if err != nil {
		t.Fatal(err)
	}
	logMu.Lock()
	defer logMu.Unlock()
	if want := "refused a connection: peer uid " + strings.TrimSpace(string(uid)); !strings.Contains(holderLog.String(), want) {
		t.Errorf("the other user's connection did not reach the holder's check (%q not in its log): %s", want, holderLog.String())
	}
}
