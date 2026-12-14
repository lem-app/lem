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
