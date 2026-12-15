// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build darwin

package hostuser

import (
	"context"
	"fmt"
	"os/exec"
	"os/user"
	"strconv"
	"time"

	"golang.org/x/sys/unix"
)

func ReadBootID() (string, error) {
	s, err := unix.Sysctl("kern.bootsessionuuid")
	if err != nil {
		return "", fmt.Errorf("sysctl kern.bootsessionuuid: %w", err)
	}
	return ParseBootSessionUUID(s)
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
	return LookupAccountBSD(ctx, uid, idP, home)
}
