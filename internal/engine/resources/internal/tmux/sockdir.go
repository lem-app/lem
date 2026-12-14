// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package tmux

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// Otherwise another user could put their own tmux server at the path and get the browser's terminal:
// tmux checks its default socket directory, never a -S path.
func checkSocketDir(sock string, uid int) error {
	if !filepath.IsAbs(sock) || filepath.Clean(sock) != sock {
		return fmt.Errorf("tmux socket %q is not a clean absolute path", sock)
	}
	dir := filepath.Dir(sock)
	fi, err := os.Lstat(dir)
	if err != nil {
		return fmt.Errorf("tmux socket directory: %w", err)
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	switch {
	case !fi.IsDir():
		return fmt.Errorf("tmux socket directory %s is not a directory (a symlink?)", dir)
	case !ok || int(st.Uid) != uid:
		return fmt.Errorf("tmux socket directory %s is not owned by uid %d", dir, uid)
	case fi.Mode().Perm()&0o022 != 0:
		return fmt.Errorf("tmux socket directory %s is writable by others (%v)", dir, fi.Mode().Perm())
	}
	return nil
}
