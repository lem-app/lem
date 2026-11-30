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
