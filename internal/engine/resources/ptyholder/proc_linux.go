// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"
)

// proc names one process for as long as it lives: a process ID alone is given to another
// process later.
type proc struct {
	pid   int
	start uint64
}

const procRoot = "/proc"

// procIsOwn says whether the process table at root is the one the holder itself is in: its
// "self" is the holder. One mounted from another process namespace lists other processes under
// the same numbers, and a signal sent by what it says would reach a stranger.
func procIsOwn(root string, pid int) bool {
	link, err := os.Readlink(filepath.Join(root, "self"))
	return err == nil && link == strconv.Itoa(pid)
}

// Looked at once: what is mounted at /proc does not change under a running holder's feet
// without its sessions' numbers changing meaning too.
var ownProc = sync.OnceValue(func() bool { return procIsOwn(procRoot, os.Getpid()) })

// sessionProcs lists the processes of session sid that still run, from /proc; false when
// /proc cannot be read or is not the holder's own.
func sessionProcs(sid int) ([]proc, bool) {
	if !ownProc() {
		return nil, false
	}
	return listSession(procRoot, sid)
}

func listSession(root string, sid int) ([]proc, bool) {
	ents, err := os.ReadDir(root)
	if err != nil {
		return nil, false
	}
	var out []proc
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		if p, session, ok := readStat(root, pid); ok && session == sid {
			out = append(out, p)
		}
	}
	return out, true
}

func readStat(root string, pid int) (p proc, session int, ok bool) {
	b, err := os.ReadFile(filepath.Join(root, strconv.Itoa(pid), "stat"))
	if err != nil {
		return proc{}, 0, false
	}
	p, session, ok = parseStat(b)
	p.pid = pid
	return p, session, ok
}

// parseStat reads the session and the start time from a /proc/PID/stat line; not ok for a
// zombie, which is in no position to do anything. The command's name is the program's to
// choose and may hold spaces, parentheses and line ends, so the fields are counted from the
// last ")": nothing after the name holds one.
func parseStat(b []byte) (p proc, session int, ok bool) {
	i := bytes.LastIndexByte(b, ')')
	if i < 0 {
		return proc{}, 0, false
	}
	f := bytes.Fields(b[i+1:])
	// f[0] is the state, f[3] the session, f[19] the start time.
	if len(f) < 20 || string(f[0]) == "Z" {
		return proc{}, 0, false
	}
	session, err1 := strconv.Atoi(string(f[3]))
	start, err2 := strconv.ParseUint(string(f[19]), 10, 64)
	if err1 != nil || err2 != nil {
		return proc{}, 0, false
	}
	return proc{start: start}, session, true
}

// signalProc sends sigs to p if it is still the process that was listed: the same start time,
// in session sid. The process is held by a descriptor first and looked at after, so that what
// is signalled is what was looked at, whatever became of its number meanwhile; where the
// kernel has no such descriptor, the look and the signal are only as close as two calls.
func signalProc(p proc, sid int, sigs ...syscall.Signal) bool {
	return signalProcIn(procRoot, p, sid, sigs...)
}

func signalProcIn(root string, p proc, sid int, sigs ...syscall.Signal) bool {
	fd, err := unix.PidfdOpen(p.pid, 0)
	if err == unix.ESRCH {
		return false
	}
	if err == nil {
		defer unix.Close(fd)
	}
	if now, session, ok := readStat(root, p.pid); !ok || now != p || session != sid {
		return false
	}
	for _, sig := range sigs {
		if err == nil {
			_ = unix.PidfdSendSignal(fd, sig, nil, 0)
		} else {
			_ = syscall.Kill(p.pid, sig)
		}
	}
	return true
}

// awaitExit returns when the child pid has exited, and leaves it to be collected: until it
// is, its number is given to no other process.
func awaitExit(pid int) error {
	for {
		var info unix.Siginfo
		err := unix.Waitid(unix.P_PID, pid, &info, unix.WEXITED|unix.WNOWAIT, nil)
		if err != unix.EINTR {
			return err
		}
	}
}

// workingDir is the folder process pid works in, if it is in session sid both before and after
// the folder is read: a number given to another process meanwhile is not taken for it. A
// folder that was removed is none.
func workingDir(pid, sid int) (string, bool) {
	if !ownProc() {
		return "", false
	}
	return workingDirIn(procRoot, pid, sid)
}

func workingDirIn(root string, pid, sid int) (string, bool) {
	before, session, ok := readStat(root, pid)
	if !ok || session != sid {
		return "", false
	}
	dir, err := os.Readlink(filepath.Join(root, strconv.Itoa(pid), "cwd"))
	if err != nil || !filepath.IsAbs(dir) || strings.HasSuffix(dir, " (deleted)") {
		return "", false
	}
	if after, session, ok := readStat(root, pid); !ok || after != before || session != sid {
		return "", false
	}
	return dir, true
}
