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
	"sync/atomic"
)

// The program that serves a port (ADR-0013 §5.2): what a share of an app
// pins for its guests, so that a different program on the shared port
// (the owner's `python3 -m http.server 8000` after a shared Django on 8000,
// or another project's `npm run dev` on the same port) is never served to
// them. The identity of a process is its executable's absolute path, its
// working directory and its arguments, read only for a process of the
// engine's own UID. The working directory is part of it because most dev
// servers are started with the same command line in every project.
//
// Every listening socket that would take a dial (ListenerRows: the rows of
// the level that wins, both families where a dual-stack socket takes
// IPv4) is resolved to its holder, and all must be one program: with
// SO_REUSEPORT the kernel spreads connections over all of them, so a
// second program bound to the port beside the pinned one is never
// admitted. A prefork server whose master holds every socket resolves to
// the master for each, and keeps working.
//
//   - Linux: each LISTEN row's socket inode is matched in /proc/<pid>/fd of
//     the engine user's processes, in ascending PID order, and its first
//     holder's exe link, cwd link and cmdline are read. Of a server whose
//     workers hold the socket too (prefork), that is the parent, which
//     started first. The scan has discovery's bounds (maxProcs, maxFDs).
//   - darwin: the same rule. The table's so_last_pid is not the holder:
//     XNU moves it to any process that binds, listens, polls, selects or
//     registers the socket with kqueue (uipc_socket.c: sopoll,
//     soo_kqfilter call so_update_last_owner_locked; accept moves the
//     accepted socket's, not the listener's), so it follows whichever
//     worker of a prefork server last waited on the listener. The engine
//     user's processes (kern.proc.uid) are walked in ascending PID order
//     and each one's socket descriptors read (PROC_PIDLISTFDS,
//     PROC_PIDFDSOCKETINFO) until every row's socket is found: a socket
//     whose soi_so and generation are a row's xso_so and inp_gencnt is that
//     row's, and its first holder's executable
//     path (PROC_PIDPATHINFO, which must be absolute), working directory
//     (PROC_PIDVNODEPATHINFO) and arguments (kern.procargs2) are read,
//     only for a process whose real and effective UID are the engine's and
//     whose start time did not change while it was read.
//
// A resolve that cannot tell (no holder found, a bound passed, a read that
// failed, holders that are different programs) is an error: the caller
// treats it as another program (guests fail closed). It is not a boundary
// against the owner's own processes, which can exec anything with any
// arguments; it catches the owner's mistake of serving something else on
// a shared port.

// maxCmdline bounds the arguments read for one process. Past it the
// program cannot be told.
const maxCmdline = 256 << 10

// ErrNoProgram is a resolve that could not tell which program serves the
// listener.
var ErrNoProgram = errors.New("loopback: the program serving the port cannot be told")

// identity is one process's program: what programDigest hashes.
type identity struct {
	exe, cwd string
	args     []byte // argv, argv[0] first, each ended by NUL
}

// ListenerRows is FindListener for a dial to a, with the rows of the
// winning level (the sockets that would take the connection).
func ListenerRows(t Tables, a netip.AddrPort) (Listener, []Socket) { return findListener(t, a) }

// keyNonce makes a darwin key of a row without a socket handle unique, so
// that no cached resolve is ever taken for it.
var keyNonce atomic.Uint64

// SocketKey identifies the listening sockets of rows: on Linux their
// inodes, on darwin (whose table has none) their socket handles (xso_so)
// with their PCB generations (inp_gencnt, never reused, so a handle the
// kernel hands to a new socket is another key). While it is the same, so
// is the program that a resolve found for it, so a caller resolves once
// per listening socket, that is once per restart of the app, not per
// request. The darwin key is the socket's own, not so_last_pid, which
// moves among the processes that wait on the socket (a prefork server's
// workers) and would make one listener many keys.
func SocketKey(t Tables, rows []Socket) string {
	var ks []string
	for _, s := range rows {
		if t.Darwin {
			k := strconv.FormatUint(s.Handle, 16) + "." + strconv.FormatUint(s.Gen, 10)
			if s.Handle == 0 || s.Gen == 0 {
				k = "?" + strconv.FormatUint(keyNonce.Add(1), 10)
			}
			ks = append(ks, k+"/"+strconv.FormatUint(uint64(s.UID), 10))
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
// rows in t, for the engine's user uid: SHA-256 over its executable's
// path, working directory and arguments (programDigest), the same for
// every row's holder. root is the /proc directory (Linux, or a test's
// table on any platform). ErrNoProgram when it cannot tell, when a row is
// another user's, or when the rows are held by different programs.
func ProgramDigest(t Tables, root string, uid uint32, rows []Socket) ([32]byte, error) {
	if len(rows) == 0 {
		return [32]byte{}, fmt.Errorf("%w: no listening socket", ErrNoProgram)
	}
	for _, s := range rows {
		if s.UID != uid {
			return [32]byte{}, fmt.Errorf("%w: a listening socket of another user", ErrNoProgram)
		}
	}
	var ids []identity
	var err error
	if t.Darwin {
		ids, err = darwinPrograms(uid, rows)
	} else {
		ids, err = procPrograms(root, uid, rows)
	}
	if err != nil {
		return [32]byte{}, fmt.Errorf("%w: %v", ErrNoProgram, err)
	}
	d := programDigest(ids[0])
	for _, id := range ids[1:] {
		if programDigest(id) != d {
			return [32]byte{}, fmt.Errorf("%w: the port's listening sockets are held by different programs", ErrNoProgram)
		}
	}
	return d, nil
}

// programDigest is SHA-256("lem-program-v1" ‖ 0x00 ‖ len(exe) ‖ exe ‖
// len(cwd) ‖ cwd ‖ len(args) ‖ args), lengths as 32-bit big-endian; args
// are the arguments, argv[0] first, each ended by NUL.
func programDigest(id identity) [32]byte {
	h := sha256.New()
	h.Write([]byte("lem-program-v1\x00"))
	var n [4]byte
	for _, f := range [][]byte{[]byte(id.exe), []byte(id.cwd), id.args} {
		binary.BigEndian.PutUint32(n[:], uint32(len(f)))
		h.Write(n[:])
		h.Write(f)
	}
	return [32]byte(h.Sum(nil))
}

// procPrograms is the Linux resolve: for each of rows' socket inodes, the
// lowest-PID process of uid whose fd table holds it, and the identity of
// each such holder (once per holder: a master holding every row counts
// once).
func procPrograms(root string, uid uint32, rows []Socket) ([]identity, error) {
	want := map[uint64]int{} // inode -> its holder's PID, 0 until found
	for _, s := range rows {
		if s.Inode == 0 {
			return nil, errors.New("a listening socket without an inode")
		}
		want[s.Inode] = 0
	}
	ents, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	var pids []int
	for _, e := range ents {
		if pid, err := strconv.Atoi(e.Name()); err == nil && pid > 0 {
			pids = append(pids, pid)
		}
	}
	slices.Sort(pids)
	left, procs, budget := len(want), 0, maxFDs
	var holders []int
	for _, pid := range pids {
		if left == 0 {
			break
		}
		if procs >= maxProcs || budget <= 0 {
			return nil, errors.New("past the scan's bounds")
		}
		dir := filepath.Join(root, strconv.Itoa(pid))
		if euid, ok := processUID(dir); !ok || euid != uid {
			continue // only the engine's user's own processes
		}
		procs++
		hit := false
		socketInodes(filepath.Join(dir, "fd"), &budget, func(ino uint64) bool {
			if p, ok := want[ino]; ok && p == 0 {
				want[ino], hit = pid, true
				left--
			}
			return left > 0
		})
		if hit {
			holders = append(holders, pid)
		}
	}
	if left > 0 {
		return nil, errors.New("no process of the engine's user holds a listening socket")
	}
	ids := make([]identity, 0, len(holders))
	for _, pid := range holders {
		dir := filepath.Join(root, strconv.Itoa(pid))
		id, err := readProcProgram(dir)
		if err != nil {
			return nil, err
		}
		// Still the same process, holding its sockets: a PID reused between
		// the scan and the reads is not taken for the holder.
		mine := map[uint64]bool{}
		for ino, p := range want {
			if p == pid {
				mine[ino] = true
			}
		}
		again := maxFDs
		socketInodes(filepath.Join(dir, "fd"), &again, func(ino uint64) bool {
			delete(mine, ino)
			return len(mine) > 0
		})
		if len(mine) > 0 {
			return nil, errors.New("a holder changed while it was read")
		}
		ids = append(ids, id)
	}
	return ids, nil
}

// readProcProgram reads <dir>/exe, <dir>/cwd and <dir>/cmdline, at most
// maxCmdline bytes. Each must be read: an unreadable working directory
// fails closed. Both links drop the " (deleted)" the kernel appends to a
// path that no longer exists, the same way: a rebuilt binary, or a project
// directory removed and checked out again, is the same running process,
// and reads as the path it was started from. darwin has no such suffix:
// it reports whatever path the vnode still has, and none fails closed.
func readProcProgram(dir string) (identity, error) {
	exe, err := os.Readlink(filepath.Join(dir, "exe"))
	if err != nil {
		return identity{}, err
	}
	exe = strings.TrimSuffix(exe, " (deleted)")
	cwd, err := os.Readlink(filepath.Join(dir, "cwd"))
	if err != nil {
		return identity{}, err
	}
	cwd = strings.TrimSuffix(cwd, " (deleted)")
	f, err := os.Open(filepath.Join(dir, "cmdline"))
	if err != nil {
		return identity{}, err
	}
	defer f.Close()
	args, err := io.ReadAll(io.LimitReader(f, maxCmdline+1))
	switch {
	case err != nil:
		return identity{}, err
	case len(args) > maxCmdline:
		return identity{}, errors.New("arguments past the bound")
	case len(args) == 0 || !filepath.IsAbs(exe) || !filepath.IsAbs(cwd):
		return identity{}, errors.New("no executable, working directory or arguments")
	}
	return identity{exe: exe, cwd: cwd, args: args}, nil
}

// darwinPrograms is the darwin resolve: for each of rows' listening
// sockets, the lowest-PID process of uid that holds it (socketHolders), and
// the identity of each such holder (once per holder).
func darwinPrograms(uid uint32, rows []Socket) ([]identity, error) {
	pids, err := socketHolders(uid, rows)
	if err != nil {
		return nil, err
	}
	ids := make([]identity, 0, len(pids))
	for _, p := range pids {
		id, err := pidProgram(p, uid)
		if err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, nil
}

// ParseProcargs2 parses a kern.procargs2 buffer: argc (int32, native
// order), the executable's path ended by NUL, NUL padding up to the next
// pointer-aligned offset (XNU exec_extract_strings pads the path to the
// pointer size), then argc arguments each ended by NUL. Exactly argc
// arguments are read, so the environment that follows is never read: the
// padding is not skipped past its boundary, and an empty argument is not
// taken for padding. args is the arguments, each with its NUL.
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
	exe = string(rest[:i])
	end := (i + 1 + 7) &^ 7
	j := i + 1
	for j < end && j < len(rest) && rest[j] == 0 {
		j++
	}
	rest = rest[j:]
	start := rest
	n := 0
	for k := 0; k < argc; k++ {
		e := bytes.IndexByte(rest, 0)
		if e < 0 {
			return "", nil, errors.New("procargs2: arguments cut short")
		}
		n += e + 1
		if n > maxCmdline {
			return "", nil, errors.New("procargs2: arguments past the bound")
		}
		rest = rest[e+1:]
	}
	return exe, start[:n], nil
}
