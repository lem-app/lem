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
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"

	"golang.org/x/sys/unix"
)

// The darwin side of the host (ADR-0008 §4.1): launchd runs the tmux
// server as the gg.lem.tmux LaunchAgent, the plist names the socket, and
// the account comes from Directory Services. The parsers are in
// passwd_bsd.go, where the Linux lanes test them.

// supervisorRunning is Config.Supervisor's default. launchd is always the
// supervisor, and the -N rule (ClientArgs) already keeps the agent from
// starting a server of its own, which is what the systemd check guards on
// Linux.
func supervisorRunning() error { return nil }

// DefaultSocket is gg.lem.tmux's socket, which the agent plist passes as
// LEM_TMUX_SOCK (~/.local/lib/lem/run/tmux.sock), or "" when it is unset
// or not absolute: there is no XDG_RUNTIME_DIR on macOS.
func DefaultSocket() string {
	s := os.Getenv("LEM_TMUX_SOCK")
	if !filepath.IsAbs(s) {
		return ""
	}
	return s
}

// ReadBootID returns kern.bootsessionuuid.
func ReadBootID() (string, error) {
	s, err := unix.Sysctl("kern.bootsessionuuid")
	if err != nil {
		return "", fmt.Errorf("sysctl kern.bootsessionuuid: %w", err)
	}
	return parseBootSessionUUID(s)
}

// LookupAccount reads uid's entry with `id -P <uid>`. macOS has no getent,
// its users are not in /etc/passwd, and os/user without cgo has no shell.
func LookupAccount(ctx context.Context, uid uint32) (Account, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/id", "-P", strconv.FormatUint(uint64(uid), 10)).Output()
	if err != nil {
		return Account{}, fmt.Errorf("no account entry for uid %d: id -P: %w", uid, err)
	}
	return parseMasterPasswd(out, uid)
}
