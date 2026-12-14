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

// launchd is always the supervisor, and -N already keeps the engine from starting a server.
func supervisorRunning() error { return nil }

// macOS has no XDG_RUNTIME_DIR: the plist passes LEM_TMUX_SOCK. Symlinks are resolved once and the
// resolved path is checked and used, so no ancestor can be re-pointed later.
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

func DefaultCopyDir(sock string) string {
	if sock == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(sock), "copy")
}

func ReadBootID() (string, error) {
	s, err := unix.Sysctl("kern.bootsessionuuid")
	if err != nil {
		return "", fmt.Errorf("sysctl kern.bootsessionuuid: %w", err)
	}
	return parseBootSessionUUID(s)
}

// macOS has no getent, its users are not in /etc/passwd, and os/user has no shell.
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
