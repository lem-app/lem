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

package loopback

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// The program that serves a port (ADR-0013 §5.2): what a share of an app
// pins for its guests, so that a different program on the shared port
// (the owner's `python3 -m http.server 8000` after a shared Django on 8000)
// is never served to them. The identity is the executable's path and the
// arguments of the process that holds the listening socket, read only for
// a listener of the engine's own UID:
//
//   - Linux: the LISTEN row's socket inode is matched in /proc/<pid>/fd of
//     the engine user's processes, in ascending PID order, and the first
//     holder's exe link and cmdline are read. Of a server whose workers
//     hold the socket too (prefork), that is the parent, which started
//     first. The scan has discovery's bounds (maxProcs, maxFDs).
//   - darwin: the row's owning PID (so_last_pid, else so_e_pid, as
//     discovery reads it), whose kern.procargs2 gives the executable's path
//     and the arguments, only for a process whose real and effective UID
//     are the engine's.
//
// A resolve that cannot tell (no holder found, a bound passed, a read that
// failed) is an error: the caller treats it as another program (guests
// fail closed). It is not a boundary against the owner's own processes,
// which can exec anything with any arguments; it catches the owner's
// mistake of serving something else on a shared port.

// maxCmdline bounds the arguments read for one process. Past it the
// program cannot be told.
const maxCmdline = 256 << 10

// ErrNoProgram is a resolve that could not tell which program serves the
// listener.
var ErrNoProgram = errors.New("loopback: the program serving the port cannot be told")

// ListenerRows is FindListener for a dial to a, with the rows of the
// winning level (the sockets that would take the connection).
func ListenerRows(t Tables, a netip.AddrPort) (Listener, []Socket) { return findListener(t, a) }

// SocketKey identifies the listening sockets of rows: on Linux their
// inodes, on darwin (whose table has none) their owning PIDs. While it is
// the same, so is the program that a resolve found for it, so a caller
// resolves once per listening socket, that is once per restart of the app,
// not per request.
func SocketKey(t Tables, rows []Socket) string {
	var ks []string
	for _, s := range rows {
		if t.Darwin {
			ks = append(ks, strconv.Itoa(int(s.PID))+"/"+strconv.Itoa(int(s.EPID))+"/"+strconv.FormatUint(uint64(s.UID), 10))
		} else {
			ks = append(ks, strconv.FormatUint(s.Inode, 10)+"/"+strconv.FormatUint(uint64(s.UID), 10))
		}
	}
	slices.Sort(ks)
	prefix := "i:"
	if t.Darwin {
		prefix = "p:"
	}
	return prefix + strings.Join(ks, ",")
}

// ProgramDigest resolves the program that serves rows, the listener's
// rows in t, for the engine's user uid: SHA-256 over its executable's path
// and its arguments (programDigest). root is the /proc directory (Linux, or
// a test's table on any platform). ErrNoProgram when it cannot tell.
func ProgramDigest(t Tables, root string, uid uint32, rows []Socket) ([32]byte, error) {
	var exe string
	var args []byte
	var err error
	if t.Darwin {
		exe, args, err = darwinProgram(uid, rows)
	} else {
		exe, args, err = procProgram(root, uid, rows)
	}
	if err != nil {
		return [32]byte{}, fmt.Errorf("%w: %v", ErrNoProgram, err)
	}
	return programDigest(exe, args), nil
}

// programDigest is SHA-256("lem-program-v1" ‖ 0x00 ‖ len(exe) ‖ exe ‖
// len(args) ‖ args), lengths as 32-bit big-endian; args are the arguments,
// argv[0] first, each ended by NUL.
func programDigest(exe string, args []byte) [32]byte {
	h := sha256.New()
	h.Write([]byte("lem-program-v1\x00"))
	var n [4]byte
	binary.BigEndian.PutUint32(n[:], uint32(len(exe)))
	h.Write(n[:])
	h.Write([]byte(exe))
	binary.BigEndian.PutUint32(n[:], uint32(len(args)))
	h.Write(n[:])
	h.Write(args)
	return [32]byte(h.Sum(nil))
}

// procProgram is the Linux resolve: the lowest-PID process of uid whose fd
// table holds one of rows' socket inodes, and its exe and cmdline.
func procProgram(root string, uid uint32, rows []Socket) (string, []byte, error) {
	want := map[uint64]bool{}
	for _, s := range rows {
		if s.UID == uid && s.Inode != 0 {
			want[s.Inode] = true
		}
	}
	if len(want) == 0 {
		return "", nil, errors.New("no socket inode of the engine's user")
	}
	ents, err := os.ReadDir(root)
	if err != nil {
		return "", nil, err
	}
	var pids []int
	for _, e := range ents {
		if pid, err := strconv.Atoi(e.Name()); err == nil && pid > 0 {
			pids = append(pids, pid)
		}
	}
	slices.Sort(pids)
	procs, budget := 0, maxFDs
	holds := func(dir string, budget *int) bool {
		hit := false
		socketInodes(filepath.Join(dir, "fd"), budget, func(ino uint64) bool {
			hit = want[ino]
			return !hit
		})
		return hit
	}
	for _, pid := range pids {
		if procs >= maxProcs || budget <= 0 {
			return "", nil, errors.New("past the scan's bounds")
		}
		dir := filepath.Join(root, strconv.Itoa(pid))
		if euid, ok := processUID(dir); !ok || euid != uid {
			continue // only the engine's user's own processes
		}
		procs++
		if !holds(dir, &budget) {
			continue
		}
		exe, args, err := readProcProgram(dir)
		if err != nil {
			return "", nil, err
		}
		// Still the same process, holding the socket: a PID reused between
		// the scan and the reads is not taken for the holder.
		again := maxFDs
		if !holds(dir, &again) {
			return "", nil, errors.New("the holder changed while it was read")
		}
		return exe, args, nil
	}
	return "", nil, errors.New("no process of the engine's user holds the socket")
}

// readProcProgram reads <dir>/exe (without the " (deleted)" a replaced
// binary's link shows, so rebuilding a running program does not change it)
// and <dir>/cmdline, at most maxCmdline bytes.
func readProcProgram(dir string) (string, []byte, error) {
	exe, err := os.Readlink(filepath.Join(dir, "exe"))
	if err != nil {
		return "", nil, err
	}
	exe = strings.TrimSuffix(exe, " (deleted)")
	f, err := os.Open(filepath.Join(dir, "cmdline"))
	if err != nil {
		return "", nil, err
	}
	defer f.Close()
	args, err := io.ReadAll(io.LimitReader(f, maxCmdline+1))
	switch {
	case err != nil:
		return "", nil, err
	case len(args) > maxCmdline:
		return "", nil, errors.New("arguments past the bound")
	case len(args) == 0 || exe == "":
		return "", nil, errors.New("no executable or arguments")
	}
	return exe, args, nil
}

// darwinProgram is the darwin resolve: of rows of uid, the lowest owning
// PID (so_last_pid, else so_e_pid), and its kern.procargs2.
func darwinProgram(uid uint32, rows []Socket) (string, []byte, error) {
	var pid int32
	for _, s := range rows {
		p := s.PID
		if p <= 0 {
			p = s.EPID
		}
		if s.UID == uid && p > 0 && (pid == 0 || p < pid) {
			pid = p
		}
	}
	if pid == 0 {
		return "", nil, errors.New("no owning process of the engine's user")
	}
	return pidProgram(pid, uid)
}

// ParseProcargs2 parses a kern.procargs2 buffer: argc (int32, native
// order), the executable's path ended by NUL, NUL padding, then argc
// arguments each ended by NUL (the environment that follows is not read).
// args is the arguments, each with its NUL.
func ParseProcargs2(b []byte) (exe string, args []byte, err error) {
	if len(b) < 4 {
		return "", nil, errors.New("procargs2: short")
	}
	argc := int(int32(binary.NativeEndian.Uint32(b)))
	rest := b[4:]
	i := bytes.IndexByte(rest, 0)
	if argc <= 0 || argc > maxCmdline || i <= 0 {
		return "", nil, errors.New("procargs2: no executable or arguments")
	}
	exe, rest = string(rest[:i]), rest[i:]
	for len(rest) > 0 && rest[0] == 0 {
		rest = rest[1:]
	}
	start := rest
	n := 0
	for k := 0; k < argc; k++ {
		j := bytes.IndexByte(rest, 0)
		if j < 0 {
			return "", nil, errors.New("procargs2: arguments cut short")
		}
		n += j + 1
		rest = rest[j+1:]
	}
	if n > maxCmdline {
		return "", nil, errors.New("procargs2: arguments past the bound")
	}
	return exe, start[:n], nil
}
