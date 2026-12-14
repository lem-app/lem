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

func supervisorRunning() error { return SystemdUserRunning() }

func DefaultSocket() string {
	rt := os.Getenv("XDG_RUNTIME_DIR")
	if rt == "" {
		return ""
	}
	return filepath.Join(rt, "lem-tmux", "tmux.sock")
}

// Never in lem-tmux's runtime directory, which systemd deletes whenever lem-tmux.service stops or restarts.
func DefaultCopyDir(string) string {
	rt := os.Getenv("XDG_RUNTIME_DIR")
	if rt == "" || !filepath.IsAbs(rt) {
		return ""
	}
	return filepath.Join(filepath.Clean(rt), "lem", "copy")
}

func ReadBootID() (string, error) {
	b, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(b)), nil
}

// getent, so NSS sources count as with getpwuid(3).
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
