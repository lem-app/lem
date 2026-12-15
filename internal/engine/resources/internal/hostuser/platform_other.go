// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !darwin

package hostuser

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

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
