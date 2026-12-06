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

package tmux

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"time"

	"golang.org/x/sys/unix"
)

// The darwin side of the host (ADR-0008 §4.1): launchd runs the tmux
// server as the gg.lem.tmux LaunchAgent, the plist names the socket, and
// the account comes from Directory Services. The parsers and rules are in
// passwd_bsd.go and sockdir.go, where the Linux lanes test them.

// supervisorRunning is Config.Supervisor's default. launchd is always the
// supervisor, and the -N rule (ClientArgs) already keeps the engine from
// starting a server of its own, which is what the systemd check guards on
// Linux.
func supervisorRunning() error { return nil }

// DefaultSocket is gg.lem.tmux's socket, which the engine plist passes as
// LEM_TMUX_SOCK (~/.local/lib/lem/run/tmux.sock): there is no
// XDG_RUNTIME_DIR on macOS. It is "" (terminals unavailable) when the
// variable is unset, or when the path fails checkSocketDir: its directory
// is not this user's own, or is writable by others. The directory's
// symlinks are resolved once, here, and the resolved path is the one
// checked and used, so no symlink in an ancestor can be re-pointed later
// (review macos-runtime-1 N-V3).
func DefaultSocket() string {
	s := os.Getenv("LEM_TMUX_SOCK")
	if s == "" {
		return ""
	}
	if !filepath.IsAbs(s) || filepath.Clean(s) != s {
		log.Printf("tmux: LEM_TMUX_SOCK refused: %q is not a clean absolute path", s)
		return ""
	}
	dir, err := filepath.EvalSymlinks(filepath.Dir(s))
	if err == nil {
		s = filepath.Join(dir, filepath.Base(s))
		err = checkSocketDir(s, os.Geteuid())
	}
	if err != nil {
		log.Printf("tmux: LEM_TMUX_SOCK refused: %v", err)
		return ""
	}
	return s
}

// DefaultCopyDir is the copy watches' FIFO directory on darwin: copy/ in
// the socket's directory, ~/.local/lib/lem/run, which the installer made
// 0700 and checkSocketDir checked (DefaultSocket), and from which launchd
// removes nothing. "" without a socket.
func DefaultCopyDir(sock string) string {
	if sock == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(sock), "copy")
}

// ReadBootID returns kern.bootsessionuuid.
func ReadBootID() (string, error) {
	s, err := unix.Sysctl("kern.bootsessionuuid")
	if err != nil {
		return "", fmt.Errorf("sysctl kern.bootsessionuuid: %w", err)
	}
	return parseBootSessionUUID(s)
}

// LookupAccount reads uid's entry with `id -P <uid>`: macOS has no getent,
// its users are not in /etc/passwd, and os/user has no shell. If that
// fails, the home directory comes from os/user by uid and the shell is
// /bin/zsh (lookupAccountBSD). id -P has 5 s, the whole lookup 10 s.
func LookupAccount(ctx context.Context, uid uint32) (Account, error) {
	id := strconv.FormatUint(uint64(uid), 10)
	idP := func(ctx context.Context) ([]byte, error) {
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		return exec.CommandContext(ctx, "/usr/bin/id", "-P", id).Output()
	}
	home := func(uint32) (string, uint32, error) {
		u, err := user.LookupId(id)
		if err != nil {
			return "", 0, err
		}
		n, err := strconv.ParseUint(u.Uid, 10, 32)
		if err != nil {
			return "", 0, fmt.Errorf("uid %q", u.Uid)
		}
		return u.HomeDir, uint32(n), nil
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return lookupAccountBSD(ctx, uid, idP, home)
}
