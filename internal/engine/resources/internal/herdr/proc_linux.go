// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package herdr

import (
	"bytes"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// procRoot is where the kernel shows processes; a test shows its own.
var procRoot = "/proc"

// procName is the name the kernel keeps for process pid: its program file's, cut to 15 bytes.
func procName(pid int) string {
	b, ok := readProc(pid, "comm", 64)
	if !ok {
		return ""
	}
	return strings.TrimSuffix(string(b), "\n")
}

// procText is the NUL-separated list in file name of process pid: its arguments or environment.
// Only another process of this user's can be read, and one that is longer than any herdr client
// is given is not taken.
func procText(pid int, name string) ([]string, bool) {
	b, ok := readProc(pid, name, maxProcText)
	if !ok {
		return nil, false
	}
	b = bytes.TrimSuffix(b, []byte{0})
	if len(b) == 0 {
		return []string{}, true
	}
	return strings.Split(string(b), "\x00"), true
}

// readProc reads file name of process pid, if it is at most max bytes; a test reads otherwise.
var readProc = func(pid int, name string, max int) ([]byte, bool) {
	f, err := os.Open(filepath.Join(procRoot, strconv.Itoa(pid), name))
	if err != nil {
		return nil, false
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, int64(max)+1))
	if err != nil || len(b) > max {
		return nil, false
	}
	return b, true
}

// peerOf is the user and the process the kernel recorded for the other end: the one listening.
func peerOf(c *net.UnixConn) (uid, pid int, err error) {
	rc, err := c.SyscallConn()
	if err != nil {
		return -1, 0, err
	}
	var cred *unix.Ucred
	var gerr error
	if err := rc.Control(func(fd uintptr) {
		cred, gerr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return -1, 0, err
	}
	if gerr != nil {
		return -1, 0, gerr
	}
	return int(cred.Uid), int(cred.Pid), nil
}

// procStart is when process pid began, in the kernel's ticks since boot: with the number, it names
// one process, as the number alone is given again.
func procStart(pid int) (uint64, bool) {
	b, ok := readProc(pid, "stat", 4096)
	if !ok {
		return 0, false
	}
	// The second field is the program's name between brackets, and may hold anything.
	i := bytes.LastIndexByte(b, ')')
	if i < 0 {
		return 0, false
	}
	f := bytes.Fields(b[i+1:])
	if len(f) < 20 {
		return 0, false
	}
	n, err := strconv.ParseUint(string(f[19]), 10, 64)
	return n, err == nil
}
