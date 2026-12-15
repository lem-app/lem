// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package hostuser

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// Otherwise another user could put their own server at the path and get the browser's terminal.
// what names the socket in the error; deny holds the permission bits the directory may not
// have: 0o022 for one others may read, 0o077 for one that is the user's alone.
func CheckSocketDir(what, sock string, uid int, deny os.FileMode) error {
	if !filepath.IsAbs(sock) || filepath.Clean(sock) != sock {
		return fmt.Errorf("%s %q is not a clean absolute path", what, sock)
	}
	dir := filepath.Dir(sock)
	fi, err := os.Lstat(dir)
	if err != nil {
		return fmt.Errorf("%s directory: %w", what, err)
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	switch {
	case !fi.IsDir():
		return fmt.Errorf("%s directory %s is not a directory (a symlink?)", what, dir)
	case !ok || int(st.Uid) != uid:
		return fmt.Errorf("%s directory %s is not owned by uid %d", what, dir, uid)
	case fi.Mode().Perm()&deny != 0:
		open := "writable by"
		if deny&0o055 != 0 {
			open = "open to"
		}
		return fmt.Errorf("%s directory %s is %s others (%v)", what, dir, open, fi.Mode().Perm())
	}
	return nil
}
