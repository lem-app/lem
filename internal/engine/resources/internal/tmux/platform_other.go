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

//go:build !darwin

package tmux

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// The Linux side of the host: systemd --user, XDG_RUNTIME_DIR, /proc and
// NSS. platform_darwin.go is the launchd counterpart (ADR-0008 §4.1).

// supervisorRunning is Config.Supervisor's default: a user manager.
func supervisorRunning() error { return SystemdUserRunning() }

// DefaultSocket is lem-tmux.service's socket, %t/lem-tmux/tmux.sock, or
// "" when XDG_RUNTIME_DIR is unset.
func DefaultSocket() string {
	rt := os.Getenv("XDG_RUNTIME_DIR")
	if rt == "" {
		return ""
	}
	return filepath.Join(rt, "lem-tmux", "tmux.sock")
}

// DefaultCopyDir is the copy watches' FIFO directory: copy/ in the
// engine's own runtime directory, %t/lem (lem-engine.service's
// RuntimeDirectory=lem, 0700), never in lem-tmux's, which systemd deletes
// whenever lem-tmux.service stops or restarts while the engine runs on.
// The engine makes it where it is missing (an engine run by hand). "" when
// XDG_RUNTIME_DIR is unset.
func DefaultCopyDir(string) string {
	rt := os.Getenv("XDG_RUNTIME_DIR")
	if rt == "" || !filepath.IsAbs(rt) {
		return ""
	}
	return filepath.Join(filepath.Clean(rt), "lem", "copy")
}

// ReadBootID returns /proc/sys/kernel/random/boot_id.
func ReadBootID() (string, error) {
	b, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(b)), nil
}

// LookupAccount reads uid's passwd entry through getent (so NSS sources
// count, like getpwuid(3)), falling back to /etc/passwd where getent is
// missing.
func LookupAccount(ctx context.Context, uid uint32) (Account, error) {
	id := strconv.FormatUint(uint64(uid), 10)
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if out, err := exec.CommandContext(ctx, "getent", "passwd", id).Output(); err == nil {
		if a, ok := parsePasswd(out, uid); ok {
			return a, nil
		}
	}
	b, err := os.ReadFile("/etc/passwd")
	if err != nil {
		return Account{}, err
	}
	if a, ok := parsePasswd(b, uid); ok {
		return a, nil
	}
	return Account{}, fmt.Errorf("no passwd entry for uid %d", uid)
}
