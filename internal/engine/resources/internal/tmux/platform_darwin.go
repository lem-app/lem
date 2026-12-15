// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build darwin

package tmux

import (
	"context"
	"log"
	"os"
	"path/filepath"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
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

func ReadBootID() (string, error) { return hostuser.ReadBootID() }

func LookupAccount(ctx context.Context, uid uint32) (Account, error) {
	return hostuser.LookupAccount(ctx, uid)
}
