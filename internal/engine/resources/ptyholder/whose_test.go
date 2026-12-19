// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"os"
	"regexp"
	"strconv"
	"testing"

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
