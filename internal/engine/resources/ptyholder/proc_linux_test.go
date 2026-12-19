// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

// statLine is a /proc/PID/stat line of a process with that command name, session and start
// time, as the kernel writes it: the name as it is, between parentheses.
func statLine(pid int, comm, state string, session int, start uint64) []byte {
	rest := fmt.Sprintf("%s 1 %d %d 34816 %d 4194304 100 0 0 0 1 2 0 0 20 0 1 0 %d 1000000 200 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0",
		state, pid, session, pid, start)
	return []byte(fmt.Sprintf("%d (%s) %s\n", pid, comm, rest))
}

// A program names itself as it likes, and the name stands in the middle of the line the
// session is read from: no name makes a process seem to be in a session it is not in.
func TestParseStatIsNotMisledByTheCommandName(t *testing.T) {
	for _, comm := range []string{
		"sleep",
		"x) S 1 1 4242 0 -1",
		"a) R 1 4242 4242 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 99 (",
		"((((",
		"))))",
		") Z 1 1 4242",
		"tab\there",
		"line\nbreak) S 1 1 4242 0",
		" ",
		"",
	} {
		p, session, ok := parseStat(statLine(77, comm, "S", 5150, 123456))
		if !ok || session != 5150 || p.start != 123456 {
			t.Errorf("name %q: session %d, start %d, ok %v; the process is in session 5150 and started at 123456", comm, session, p.start, ok)
		}
	}
	if _, _, ok := parseStat(statLine(77, "gone", "Z", 5150, 1)); ok {
		t.Error("a process that has exited is taken for one that runs")
	}
	for _, line := range []string{"", "77", "77 (x", "77 (x)", "77 (x) S 1 2", "77 (x) S 1 2 x 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21"} {
		if _, _, ok := parseStat([]byte(line)); ok {
			t.Errorf("%q was read as a process", line)
		}
	}
}

// The tests that look for a shell left behind take one that has exited for gone, also while the
// kernel is still collecting it, and every other for running.
func TestRunsIsFalseOnlyOfAnExitedProcess(t *testing.T) {
	for _, state := range []string{"Z", "X", "x"} {
		if runs(statLine(77, "x) S 1", state, 5150, 1)) {
			t.Errorf("state %s: an exited process is taken for one that runs", state)
		}
	}
	for _, state := range []string{"R", "S", "D", "T", "t", "I"} {
		if !runs(statLine(77, "x) Z 1", state, 5150, 1)) {
			t.Errorf("state %s: a process that is there is taken for an exited one", state)
		}
	}
}

// A process table that is not the holder's own is not believed: its numbers are other
// processes'.
func TestForeignProcessTableIsNotUsed(t *testing.T) {
	if !procIsOwn(procRoot, os.Getpid()) || !ownProc() {
		t.Fatal("the test's own /proc is not taken for its own")
	}
	if _, ok := sessionProcs(os.Getpid()); !ok {
		t.Error("the test's own /proc is not listed")
	}
	root := t.TempDir()
	for name, target := range map[string]string{"another process's": strconv.Itoa(os.Getpid() + 1), "no number": "self", "none": ""} {
		_ = os.Remove(filepath.Join(root, "self"))
		if target != "" {
			if err := os.Symlink(target, filepath.Join(root, "self")); err != nil {
				t.Fatal(err)
			}
		}
		if procIsOwn(root, os.Getpid()) {
			t.Errorf("a process table whose self is %s was taken for the holder's own", name)
		}
	}
}

// A process is signalled only if it is still the one that was listed: the same start time, in
// the same session. A number that has passed to another process, or a process that has left,
// is not.
func TestSignalOnlyTheProcessThatWasListed(t *testing.T) {
	cmd := exec.Command("sleep", "600")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	pid := cmd.Process.Pid
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	listed, ok := sessionProcs(pid)
	if !ok || len(listed) != 1 || listed[0].pid != pid || listed[0].start == 0 {
		t.Fatalf("the session of pid %d: %+v, %v", pid, listed, ok)
	}
	p := listed[0]
	if signalProc(proc{pid: pid, start: p.start + 1}, pid, syscall.SIGKILL) {
		t.Error("a process with another start time was signalled as the one listed")
	}
	if signalProc(p, pid+1, syscall.SIGKILL) {
		t.Error("a process of another session was signalled as the one listed")
	}
	if !running(pid) {
		t.Fatal("the process was killed by a signal meant for another")
	}
	// A table that says otherwise of the same number is believed over the number.
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, strconv.Itoa(pid)), 0o700); err != nil {
		t.Fatal(err)
	}
	other := statLine(pid, strings.Repeat(")", 3), "S", pid, p.start+5)
	if err := os.WriteFile(filepath.Join(root, strconv.Itoa(pid), "stat"), other, 0o600); err != nil {
		t.Fatal(err)
	}
	if signalProcIn(root, p, pid, syscall.SIGKILL) || !running(pid) {
		t.Error("a process that is no longer the one listed was signalled")
	}
	if !signalProc(p, pid, syscall.SIGKILL) {
		t.Error("the process that was listed was not signalled")
	}
	_ = cmd.Wait()
	if signalProc(p, pid, syscall.SIGKILL) {
		t.Error("a process that is gone was signalled")
	}
}

// Whatever a program calls itself, the session and the start time are read from after its
// name, never from inside it; and no line at all makes the reading fail badly.
func FuzzParseStat(f *testing.F) {
	f.Add("sleep", 5150, uint64(123456), []byte("1 (init) S 0 1 1 0 -1 4194560"))
	f.Add("x) S 1 1 4242 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 99", 5150, uint64(1), statLine(77, "a", "S", 3, 4))
	f.Add(") Z 1 1 4242 (", 1, uint64(0), []byte(")"))
	f.Add("a\nb) R 2 2 2", 0, ^uint64(0), []byte("(((("))
	f.Add("", 2147483647, uint64(7), []byte{})
	f.Fuzz(func(t *testing.T, comm string, session int, start uint64, raw []byte) {
		defer noPanic(t, append([]byte(comm+"\x00"), raw...))
		_, _, _ = parseStat(raw)
		if session < 0 {
			session = -(session + 1)
		}
		p, got, ok := parseStat(statLine(77, comm, "S", session, start))
		if !ok || got != session || p.start != start {
			t.Fatalf("name %q: session %d and start %d read as %d and %d (ok %v)", comm, session, start, got, p.start, ok)
		}
	})
}

// A dropped file goes where the program in front works, by its group's number. That number
// may be a process of another session now: its folder is not taken for the terminal's.
func TestWorkingDirOnlyInTheSession(t *testing.T) {
	root := t.TempDir()
	plant := func(pid, session int, cwd string) {
		t.Helper()
		dir := filepath.Join(root, strconv.Itoa(pid))
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "stat"), statLine(pid, "sh", "S", session, 99), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(cwd, filepath.Join(dir, "cwd")); err != nil {
			t.Fatal(err)
		}
	}
	plant(10, 10, "/home/u/project")
	plant(11, 4242, "/home/stranger")
	plant(12, 10, "/home/u/gone (deleted)")
	if dir, ok := workingDirIn(root, 10, 10); !ok || dir != "/home/u/project" {
		t.Fatalf("the session's own process: %q %v", dir, ok)
	}
	if dir, ok := workingDirIn(root, 11, 10); ok {
		t.Fatalf("a process of another session was taken for the terminal's: %q", dir)
	}
	if dir, ok := workingDirIn(root, 12, 10); ok {
		t.Fatalf("a folder that was removed was taken: %q", dir)
	}
	if _, ok := workingDirIn(root, 13, 10); ok {
		t.Fatal("a process that is not there was read")
	}
}
