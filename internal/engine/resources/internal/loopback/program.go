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

// All listeners that would take a dial must resolve to one program: with SO_REUSEPORT the
// kernel spreads connections over all of them. A resolve that cannot tell is an error and
// guests fail closed. This catches the owner's mistake; it is no boundary against the
// owner's own processes.

const maxCmdline = 256 << 10

var ErrNoProgram = errors.New("loopback: the program serving the port cannot be told")

type identity struct {
	exe, cwd string
	args     []byte
}

func ListenerRows(t Tables, a netip.AddrPort) (Listener, []Socket) { return findListener(t, a) }

// so that no cached resolve is ever taken for it
var keyNonce atomic.Uint64

// On darwin the key is the socket handle with its PCB generation (never reused), not
// so_last_pid, which XNU moves to whichever prefork worker last waited on the socket.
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

func procPrograms(root string, uid uint32, rows []Socket) ([]identity, error) {
	want := map[uint64]int{}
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
		// A PID reused between the scan and the reads is not taken for the holder.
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

// An unreadable working directory fails closed. The kernel's " (deleted)" suffix is dropped
// so a rebuilt binary or re-cloned project reads as the path it was started from.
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

// XNU pads the path with NULs to pointer alignment. Exactly argc arguments are read, so the
// environment after them is never read and an empty argument is not taken for padding.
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
