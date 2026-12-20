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

// peerUID is the user the kernel recorded for the process that listens on the other end.
func peerUID(c *net.UnixConn) (int, error) {
	rc, err := c.SyscallConn()
	if err != nil {
		return -1, err
	}
	uid := -1
	var gerr error
	if err := rc.Control(func(fd uintptr) {
		var cred *unix.Ucred
		if cred, gerr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED); gerr == nil {
			uid = int(cred.Uid)
		}
	}); err != nil {
		return -1, err
	}
	return uid, gerr
}
