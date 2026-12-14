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

package attach

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/provider"
)

func slot(n *atomic.Int32) func() (func(), string) {
	return func() (func(), string) {
		n.Add(1)
		return func() { n.Add(-1) }, ""
	}
}

func TestCloseEndsTheProcess(t *testing.T) {
	var n atomic.Int32
	cmd := provider.AttachCommand{Argv: []string{"/bin/sh"}, Env: []string{"PATH=" + os.Getenv("PATH"), "TERM=xterm-256color"}}
	s, err := Open(cmd, 80, 24, slot(&n))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Write([]byte("echo READY_$((1+1))\r")); err != nil {
		t.Fatal(err)
	}
	var buf strings.Builder
	b := make([]byte, 1024)
	deadline := time.Now().Add(3 * time.Second)
	for !strings.Contains(buf.String(), "READY_2") && time.Now().Before(deadline) {
		k, err := s.Read(b)
		buf.Write(b[:k])
		if err != nil {
			break
		}
	}
	if !strings.Contains(buf.String(), "READY_2") {
		t.Fatalf("no output: %q", buf.String())
	}
	_ = s.Close()
	select {
	case <-s.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("Close did not end the stream")
	}
	deadline = time.Now().Add(3 * time.Second)
	for n.Load() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n.Load() != 0 {
		t.Fatal("slot not released: the process is still running")
	}
	if _, err := s.Read(b); err != io.EOF {
		t.Fatalf("read after close: %v", err)
	}
	if _, err := s.Write([]byte("x")); err == nil {
		t.Fatal("write after close")
	}
}

func TestRefusedBySlot(t *testing.T) {
	cmd := provider.AttachCommand{Argv: []string{"/bin/true"}}
	_, err := Open(cmd, 80, 24, func() (func(), string) { return nil, "attachment limit reached" })
	var re *RefusedError
	if !errors.As(err, &re) || re.Msg != "attachment limit reached" || !errors.Is(err, ErrRefused) {
		t.Fatalf("%v", err)
	}
}

func readUntil(t *testing.T, s *Stream, want string) {
	t.Helper()
	got := make(chan string, 1)
	go func() {
		var buf strings.Builder
		b := make([]byte, 1024)
		for !strings.Contains(buf.String(), want) {
			k, err := s.Read(b)
			buf.Write(b[:k])
			if err != nil {
				break
			}
		}
		got <- buf.String()
	}()
	select {
	case out := <-got:
		if !strings.Contains(out, want) {
			t.Fatalf("no %q in the output: %q", want, out)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("no %q in the output after 5 s", want)
	}
}

// On macOS a revoked engine with an attached terminal hung for good: the kernel
// drains a session leader's terminal output before its exit completes, and
// nothing read the PTY master after Close.
func TestCloseLetsAClientWithPendingOutputExit(t *testing.T) {
	var n atomic.Int32
	// 1 MiB, far more than a PTY buffers; "sleep & wait" so that the trap runs at once.
	script := `trap 'trap "" HUP; head -c 1048576 /dev/zero; exit 7' HUP; echo READY; while :; do sleep 1 & wait; done`
	cmd := provider.AttachCommand{Argv: []string{"/bin/sh", "-c", script}, Env: []string{"PATH=" + os.Getenv("PATH")}}
	s, err := Open(cmd, 80, 24, slot(&n))
	if err != nil {
		t.Fatal(err)
	}
	readUntil(t, s, "READY")

	start := time.Now()
	_ = s.Close() // nobody reads s from here on, as at revocation
	deadline := start.Add(10 * time.Second)
	for n.Load() != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n.Load() != 0 {
		t.Fatalf("the attach client was not reaped %v after Close: shutdown would hang", time.Since(start))
	}
	if d := time.Since(start); d > 1500*time.Millisecond {
		t.Errorf("the client was reaped %v after Close, after the kill: its output was not drained", d)
	}
	for time.Now().Before(deadline) && len(s.Exit()) == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	var fin struct {
		ExitCode int    `json:"exit_code"`
		Signal   string `json:"signal"`
	}
	if err := json.Unmarshal(s.Exit(), &fin); err != nil {
		t.Fatalf("exit trailer %q: %v", s.Exit(), err)
	}
	if fin.ExitCode != 7 || fin.Signal != "" {
		t.Fatalf("exit trailer %s: want exit 7 from the SIGHUP trap, not a kill", s.Exit())
	}
}

// The client may take the handler's whole 2 s grace to go; it ignores SIGHUP
// and runs each line it reads, so a write that got through would run.
func TestNoInputOnceCloseHasStarted(t *testing.T) {
	var n atomic.Int32
	marker := filepath.Join(t.TempDir(), "typed-after-close")
	script := `trap '' HUP; echo READY; while read -r line; do eval "$line"; done`
	cmd := provider.AttachCommand{Argv: []string{"/bin/sh", "-c", script}, Env: []string{"PATH=" + os.Getenv("PATH")}}
	s, err := Open(cmd, 80, 24, slot(&n))
	if err != nil {
		t.Fatal(err)
	}
	readUntil(t, s, "READY")
	if _, err := s.Write([]byte("echo BEFORE_$((2+3))\r")); err != nil {
		t.Fatal(err)
	}
	readUntil(t, s, "BEFORE_5")

	closed := make(chan struct{})
	go func() { _ = s.Close(); close(closed) }()
	time.Sleep(300 * time.Millisecond) // inside the 2 s grace: the client still runs
	select {
	case <-closed:
		t.Fatal("Close returned at once: the client did not ignore SIGHUP, so this proves nothing")
	default:
	}
	_, werr := s.Write([]byte("echo typed > " + marker + "\r"))
	<-closed
	time.Sleep(200 * time.Millisecond)
	if werr == nil {
		t.Error("a write was accepted after Close had started")
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("input written after Close had started reached the terminal and ran")
	}
	if n.Load() != 0 {
		t.Fatal("slot not released: the client is still running")
	}
}

// tmux before 3.3 discards its terminal's unread input as it starts. The client
// here discards input until none comes for 0.3 s (stty time 3), as tmux 3.2a's
// tcflush does; without the hold the keys go to the discarding reader.
func TestHoldInput(t *testing.T) {
	for _, hold := range []bool{true, false} {
		in := filepath.Join(t.TempDir(), "in")
		var n atomic.Int32
		cmd := provider.AttachCommand{
			Argv: []string{"/bin/sh", "-c", `stty min 0 time 3; cat >/dev/null; stty min 1 time 0; printf READY; exec cat >"$0"`, in},
			Env:  []string{"PATH=" + os.Getenv("PATH")}, Raw: true, HoldInput: hold,
		}
		s, err := Open(cmd, 80, 24, slot(&n))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Write([]byte("abc")); err != nil {
			t.Fatal(err)
		}
		readUntil(t, s, "READY")
		if hold {
			// The release, not a later Write, sends what was held.
			waitFile(t, in, "abc")
		}
		if _, err := s.Write([]byte("d")); err != nil {
			t.Fatal(err)
		}
		want := "abcd"
		if !hold {
			want = "d"
		}
		deadline := time.Now().Add(3 * time.Second)
		var got []byte
		for time.Now().Before(deadline) {
			if got, _ = os.ReadFile(in); string(got) == want {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		if string(got) != want {
			t.Errorf("hold %v: the client's input is %q, want %q", hold, got, want)
		}
		_ = s.Close()
	}
}

func waitFile(t *testing.T, path, want string) {
	t.Helper()
	var got []byte
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if got, _ = os.ReadFile(path); string(got) == want {
			return
		}
	}
	t.Fatalf("%s reads %q, want %q", path, got, want)
}

// Held input must never reach a client that outlives the close and reads its terminal later.
func TestHeldInputDroppedOnClose(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "typed")
	var n atomic.Int32
	cmd := provider.AttachCommand{
		Argv: []string{"/bin/sh", "-c", `trap '' HUP TERM; sleep 0.5; echo READY; while read -r l; do eval "$l"; done`},
		Env:  []string{"PATH=" + os.Getenv("PATH")}, Raw: true, HoldInput: true,
	}
	// Closed to its user with the handler not yet reset, so the client would still
	// get what the stream sent it.
	for _, close := range []struct {
		name string
		do   func(s *Stream)
	}{
		{"Close", func(s *Stream) { _ = s.Close() }},
		{"the stream closed, the handler not reset", func(s *Stream) { s.s.close() }},
		// The release runs after both: it waits for imu, held here.
		{"closed after the first output, before the release", func(s *Stream) {
			s.imu.Lock()
			defer s.imu.Unlock()
			select {
			case <-s.s.output:
			case <-time.After(5 * time.Second):
				t.Fatal("no output")
			}
			s.s.close()
		}},
	} {
		_ = os.Remove(marker)
		s, err := Open(cmd, 80, 24, slot(&n))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Write([]byte("echo typed > " + marker + "\n")); err != nil {
			t.Fatal(err)
		}
		close.do(s)
		time.Sleep(1500 * time.Millisecond) // past the client's first output
		if _, err := os.Stat(marker); err == nil {
			t.Errorf("%s: input held before it reached the client after it", close.name)
		}
		s.imu.Lock()
		held, holding := len(s.held), s.holding.Load()
		s.imu.Unlock()
		if held != 0 || holding {
			t.Errorf("%s: %d bytes held after, holding %v", close.name, held, holding)
		}
		_ = s.Close()
	}

	cmd.Argv = []string{"/bin/sh", "-c", "sleep 0.3"}
	s, err := Open(cmd, 80, 24, slot(&n))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Write([]byte("x")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-s.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the client did not exit")
	}
	deadline := time.Now().Add(3 * time.Second)
	for s.holding.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	s.imu.Lock()
	held, holding := len(s.held), s.holding.Load()
	s.imu.Unlock()
	if held != 0 || holding {
		t.Fatalf("after the client exited: %d bytes held, holding %v", held, holding)
	}
	_ = s.Close()
}

// Nothing is drawn yet, and a Scroll must not overtake the keys held.
func TestScrollWaitsForHeldInput(t *testing.T) {
	var n atomic.Int32
	cmd := provider.AttachCommand{
		Argv: []string{"/bin/sh", "-c", `sleep 0.5; printf READY; exec cat >/dev/null`},
		Env:  []string{"PATH=" + os.Getenv("PATH")}, Raw: true, HoldInput: true,
	}
	s, err := Open(cmd, 80, 24, slot(&n))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var scrolls atomic.Int32
	s.SetScroll(func(int) { scrolls.Add(1) })
	if _, err := s.Write([]byte("k")); err != nil {
		t.Fatal(err)
	}
	s.Scroll(3)
	if scrolls.Load() != 0 {
		t.Fatal("a Scroll ran while input was held")
	}
	readUntil(t, s, "READY")
	deadline := time.Now().Add(3 * time.Second)
	for s.holding.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	s.Scroll(3)
	if scrolls.Load() != 1 {
		t.Fatalf("after the client drew: %d scrolls, want 1", scrolls.Load())
	}
}
