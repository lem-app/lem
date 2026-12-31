// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/internal/herdr"
	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
)

// A folder on the way is only searched through: it need not be readable, as for any path.
const searchFlags = unix.O_PATH | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC

// folderOfProcess is the folder process p works in, by the kernel's word. One that was removed is
// none. That p is there after the read says that it was p's: its number was no other's before.
func folderOfProcess(p peer.Process) (string, bool) {
	dir, err := os.Readlink(fmt.Sprintf("/proc/%d/cwd", p.PID))
	if err != nil || !filepath.IsAbs(dir) || strings.HasSuffix(dir, " (deleted)") {
		return "", false
	}
	return dir, herdr.Runs(p.PID, p.Start)
}

// openNoLinks opens path in one call that refuses a link anywhere in it, and where the kernel
// is older than openat2 (5.6) or a sandbox refuses the call, one folder at a time.
func openNoLinks(path string) (int, error) {
	fd, err := unix.Openat2(unix.AT_FDCWD, path, &unix.OpenHow{
		Flags:   dirFlags,
		Resolve: unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS,
	})
	if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EPERM) {
		return walkFolder(path)
	}
	return fd, err
}
