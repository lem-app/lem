// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A process is a terminal's when the terminal's shell leads its session, and no other's: not a
// process outside every terminal, nor one that left for a session of its own.
func TestWhose(t *testing.T) {
	h, _ := serveHere(t, nil)
	for _, id := range []string{termID(), termID()} {
		h.create(id)
		ty, f := h.typist(id)
		run(t, ty, f, `sleep 600 & echo shell=$$ job=$! j$((1))`, "j1")
		m := regexp.MustCompile(`shell=(\d+) job=(\d+) j1`).FindStringSubmatch(f.shown())
		for _, s := range m[1:] {
			pid, _ := strconv.Atoi(s)
			if got, err := h.c.Whose(ctx(t), pid); err != nil || got != id {
				t.Errorf("process %d of %s is said to be %q's, %v", pid, id, got, err)
			}
		}
	}
	if got, err := h.c.Whose(ctx(t), os.Getpid()); CodeOf(err) != CodeNotFound {
		t.Errorf("a process outside every terminal is said to be %q's, %v", got, err)
	}
}

// A shell that has been collected has no process: its number may lead another session.
func TestWhoseOfACollectedShell(t *testing.T) {
	sid, err := unix.Getsid(0)
	if err != nil {
		t.Fatal(err)
	}
	tm := &term{pid: sid}
	if !tm.has(os.Getpid()) {
		t.Fatal("the control: this process is not found in its own session")
	}
	tm.reaped = true
	if tm.has(os.Getpid()) {
		t.Fatal("a process is taken for a terminal's whose shell was collected")
	}
}

// A terminal whose lock is held, however long, holds up no question about a process that is not
// in it.
func TestWhoseWaitsForNoOtherTerminal(t *testing.T) {
	stuck := &term{id: "stuck", pid: 999999999}
	s := &Server{terms: map[string]*term{"stuck": stuck, "good": {id: "good"}}}
	stuck.life.Lock()
	defer stuck.life.Unlock()
	// Often enough for either to come first.
	for i := 0; i < 20; i++ {
		done := make(chan struct{})
		go func() { defer close(done); _, _ = s.whose(os.Getpid()) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("the question waits for another terminal's lock")
		}
	}
}

// The answer is made while the shell cannot be collected: one that waited for that lock says
// what is so once it has it.
func TestWhoseIsAnsweredUnderTheShellsLock(t *testing.T) {
	sid, err := unix.Getsid(0)
	if err != nil {
		t.Fatal(err)
	}
	if (&term{pid: sid + 1}).has(os.Getpid()) {
		t.Fatal("a process is taken for one of another session")
	}
	tm := &term{pid: sid}
	tm.life.Lock()
	said := make(chan bool, 1)
	go func() { said <- tm.has(os.Getpid()) }()
	select {
	case got := <-said:
		t.Fatalf("answered %v while the shell may be collected", got)
	case <-time.After(200 * time.Millisecond):
	}
	tm.reaped = true
	tm.life.Unlock()
	if <-said {
		t.Fatal("a process is taken for a terminal's whose shell was collected meanwhile")
	}
}

// A holder from before this question does not say that it answers it, and is not asked.
func TestWhoseOfAnOlderHolder(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "holder.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sock, 0o600); err != nil {
		t.Fatal(err)
	}
	old := &reached{}
	served := make(chan struct{})
	go func() {
		defer close(served)
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			converse(c, Version, old, t.Logf)
			_ = c.Close()
		}
	}()
	_, err = (&Client{Socket: sock}).Whose(ctx(t), os.Getpid())
	_ = ln.Close()
	<-served
	if CodeOf(err) != CodeUnsupported || old.control != 0 {
		t.Fatalf("an older holder: %v, asked %d times", err, old.control)
	}
}
