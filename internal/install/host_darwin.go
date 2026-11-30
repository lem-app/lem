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

//go:build darwin

package install

import (
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// DarwinHost is Host on macOS (ADR-0008 §6.1), read only: the mounts from
// getfsstat(2), a process's executable from the kern.procargs2 sysctl.
// macOS has no cgroups and no os-release: SelfCgroup and OSRelease are
// empty, and the installer asks neither on darwin.
type DarwinHost struct{}

func (DarwinHost) Mountinfo() ([]byte, error) {
	n, err := unix.Getfsstat(nil, unix.MNT_NOWAIT)
	if err != nil {
		return nil, fmt.Errorf("getfsstat: %w", err)
	}
	buf := make([]unix.Statfs_t, n+8) // mounts may appear in between
	n, err = unix.Getfsstat(buf, unix.MNT_NOWAIT)
	if err != nil {
		return nil, fmt.Errorf("getfsstat: %w", err)
	}
	ms := make([]mount, 0, n)
	for _, s := range buf[:n] {
		ms = append(ms, mount{point: cString(s.Mntonname[:]), fstype: cString(s.Fstypename[:])})
	}
	return mountinfoLines(ms), nil
}

func (DarwinHost) SelfCgroup() ([]byte, error) { return nil, nil }

func (DarwinHost) OSRelease() ([]byte, error) { return nil, nil }

var _ Ancestry = DarwinHost{}

// maxAncestors bounds the walk up the process tree (a loop in what
// kern.proc reports would otherwise not end).
const maxAncestors = 64

// Ancestors walks kern.proc.pid's e_ppid from this process up to launchd:
// the parent first, PID 1 not included (Ancestry, ADR-0008 §6.1).
func (DarwinHost) Ancestors() ([]int, error) {
	var out []int
	pid := os.Getpid()
	for range maxAncestors {
		kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
		if err != nil {
			return nil, fmt.Errorf("kern.proc.pid %d: %w", pid, err)
		}
		ppid := int(kp.Eproc.Ppid)
		if ppid <= 1 {
			return out, nil
		}
		out = append(out, ppid)
		pid = ppid
	}
	return nil, fmt.Errorf("kern.proc: more than %d ancestors", maxAncestors)
}

// noDev is NODEV, kern.proc's e_tdev for a process with no controlling
// terminal.
const noDev = -1

// Detached: this process leads its own session (getsid(0) is its PID), has
// no controlling terminal (e_tdev is NODEV), and none of its stdin, stdout
// and stderr is a pipe or a socket, as the setsid re-run has them
// (/dev/null and a log file). A command typed in a pane is not: the pane's
// shell leads its session, which has the pane's terminal. The descriptor
// check keeps out a terminal-less session leader whose output is a pipe
// into something the bootout ends (a tmux job's run-shell, say): it would
// survive the signals and die of SIGPIPE at its next write (review
// macos-phase2-1, N1).
func (DarwinHost) Detached() bool {
	pid := os.Getpid()
	sid, err := unix.Getsid(0)
	if err != nil || sid != pid {
		return false
	}
	for fd := 0; fd <= 2; fd++ {
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil {
			return false
		}
		if t := st.Mode & unix.S_IFMT; t == unix.S_IFIFO || t == unix.S_IFSOCK {
			return false
		}
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	return err == nil && kp.Eproc.Tdev == noDev
}

// Exe is the path pid was executed as (kern.procargs2), with symlinks in
// it resolved now, as /proc/<pid>/exe reads on Linux. launchd reports the
// path it was given unresolved, so this is the version a job runs only
// because the LaunchAgent names V/lem itself, never current/lem (§6.2): a
// link that moved since the exec would otherwise name the new version.
// Another user's process gives EINVAL.
func (DarwinHost) Exe(pid int) (string, error) {
	b, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil {
		return "", fmt.Errorf("kern.procargs2 of %d: %w", pid, err)
	}
	p, err := parseProcargs2(b)
	if err != nil {
		return "", err
	}
	if r, err := filepath.EvalSymlinks(p); err == nil {
		return r, nil
	}
	return p, nil
}
