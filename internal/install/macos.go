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

package install

import (
	"errors"
	"fmt"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// makeRunDir makes ~/.local/lib/lem/run, the tmux socket's directory
// (ADR-0008 §6.4), recorded as made, and checks it as the agent checks the
// socket's parent: a real directory (never a symlink: openat O_NOFOLLOW),
// owned by this user, mode 0700. A directory that was already there and is
// not exactly that is refused, never repaired: something else made it.
func (s *session) makeRunDir() error {
	d, err := s.dirAt(s.in.Layout.RunDir())
	if err != nil {
		return err
	}
	defer d.close()
	var st unix.Stat_t
	if err := unix.Fstat(d.fd(), &st); err != nil {
		return fmt.Errorf("install: %s: %w", d.path, err)
	}
	if int(st.Uid) != s.in.EUID || st.Mode&0o777 != 0o700 {
		return refuse(ErrNotOurs, fmt.Sprintf("%s is owned by uid %d with mode %04o, not yours with 0700: the terminal server's socket goes there", d.path, st.Uid, st.Mode&0o7777),
			"move it aside (it is not the installer's), then run lem install again")
	}
	return nil
}

// What macOS phase 1 (ADR-0008 §11) does and does not do, in one place:
// lem install (fresh or a repair of the installed version) and a plain
// lem uninstall work; updating, rolling back, the detached re-run from a
// Lem terminal and linger do not, and refuse with these texts.

// ErrNotOnMacOS is the refusal of what is not on macOS yet (ADR-0008
// phase 2), or never (linger).
var ErrNotOnMacOS = errors.New("not on macOS")

// darwinLifetime replaces the linger question on macOS (ADR-0008 §6.3).
const darwinLifetime = "On macOS Lem runs while you are logged in to this Mac: a locked screen or a sleeping display is fine, a logout or a reboot stops the agent and ends every terminal until you log in again (macOS has no linger).\n" +
	"  A Mac that must come back by itself after a reboot needs automatic login for this user (System Settings > Users & Groups; macOS disables it while FileVault is on), and must not sleep.\n" +
	"  Reading ~/Documents, ~/Desktop or ~/Downloads from a Lem terminal may need Full Disk Access for tmux (System Settings > Privacy & Security), again after brew upgrade tmux; LAN-direct connections may wait for the Local Network question."

// errUpdateNotOnMacOS refuses lem install over another installed version,
// which is an update.
func errUpdateNotOnMacOS(cur, v string) error {
	return refuse(ErrNotOnMacOS, fmt.Sprintf("version %s is installed, and updating it to %s is not on macOS yet (ADR-0008 phase 2)", cur, v),
		darwinReinstall)
}

// darwinReinstall is the way to a new version on macOS until then.
const darwinReinstall = "to move to another version: lem uninstall --yes (the state directory, and so the enrollment, is kept), then run install.sh again"

// darwinTerminalsPending is the "terminal server restart pending" note on
// macOS, where lem update --restart-terminals is phase 2 (review
// macos-installer-1, N4): the changed plist or tmux.conf takes effect at
// the next login, or at once by booting the job out and in.
func (in *Installer) darwinTerminalsPending() string {
	return fmt.Sprintf("terminal server restart pending: gg.lem.tmux.plist or tmux.conf changed. It takes effect at your next login; to apply it now (this ends every terminal), from a terminal outside Lem run:\n"+
		"    launchctl bootout gui/%d/gg.lem.tmux; launchctl bootstrap gui/%d %s",
		in.EUID, in.EUID, filepath.Join(in.Layout.UnitDir(), plistTmux))
}

// errNotOnMacOSYet refuses a command of phase 2.
func errNotOnMacOSYet(what string) error {
	return refuse(ErrNotOnMacOS, what+" is not on macOS yet (ADR-0008 phase 2)", darwinReinstall)
}
