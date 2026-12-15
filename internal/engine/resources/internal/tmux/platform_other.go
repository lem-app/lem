// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !darwin

package tmux

import (
	"context"
	"os"
	"path/filepath"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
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

func ReadBootID() (string, error) { return hostuser.ReadBootID() }

func LookupAccount(ctx context.Context, uid uint32) (Account, error) {
	return hostuser.LookupAccount(ctx, uid)
}
