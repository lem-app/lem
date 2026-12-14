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
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// A directory already there that is not exactly this is refused, never repaired: something else made it.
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

var ErrNotOnMacOS = errors.New("not on macOS")

const darwinLifetime = "On macOS Lem runs while you are logged in to this Mac: a locked screen or a sleeping display is fine, a logout or a reboot stops the engine and ends every terminal until you log in again (macOS has no linger).\n" +
	"  A Mac that must come back by itself after a reboot needs automatic login for this user (System Settings > Users & Groups; macOS disables it while FileVault is on), and must not sleep.\n" +
	"  Reading ~/Documents, ~/Desktop or ~/Downloads from a Lem terminal may need Full Disk Access for tmux (System Settings > Privacy & Security), again after brew upgrade tmux; LAN-direct connections may wait for the Local Network question."

func (in *Installer) darwinTerminalsPending() string {
	return "terminal server restart pending: gg.lem.tmux.plist or tmux.conf changed. It takes effect at your next login; to apply it now (this ends every terminal): lem update --restart-terminals"
}

// The Login Items toggle leaves nothing launchctl print-disabled shows, and reading BTM needs an
// administrator, so the plist and the list row decide. A job booted out another way reads as off too.
func (s *session) engineOff(u UnitStatus) bool {
	return s.in.Layout.darwin() && u.LoadState != "loaded" && s.enginePlistPlaced() && !StoppedItself(s.in.Layout)
}

func (s *session) darwinEngineOff(v string) {
	if s.offSaid {
		return
	}
	s.offSaid = true
	s.in.say("Lem is turned off in System Settings > General > Login Items & Extensions (gg.lem.engine is not loaded), so the engine was not started and not health-checked: version %s is in place and starts when you turn \"lem\" back on there.\n"+
		"  If \"lem\" is already on there, the job was stopped another way (launchctl bootout): log out and in again, or turn \"lem\" off and on.", v)
}

type Ancestry interface {
	Ancestors() ([]int, error)
	Detached() bool
}

// TMUX can be unset or rewritten, ancestry cannot. Unreadable jobs or ancestry mean inside: the
// re-run outside is safe from anywhere, stopping one's own terminal is not.
func (in *Installer) insideLemDarwin(ctx context.Context) bool {
	a, ok := in.Host.(Ancestry)
	if ok && a.Detached() {
		return false
	}
	if sock, _, found := strings.Cut(in.Env["TMUX"], ","); found && filepath.Clean(sock) == in.Layout.TmuxSock() {
		return true
	}
	if !ok {
		return false
	}
	jobs := map[int]bool{}
	for _, u := range []string{in.Layout.tmuxUnit(), in.Layout.engineUnit(), in.Layout.legacyEngineUnit()} {
		st, err := in.Systemd.Show(ctx, u)
		if err != nil {
			return true
		}
		if st.MainPID > 1 {
			jobs[st.MainPID] = true
		}
	}
	if len(jobs) == 0 {
		return false
	}
	pids, err := a.Ancestors()
	if err != nil {
		return true
	}
	for _, p := range pids {
		if jobs[p] {
			return true
		}
	}
	return false
}

func (l Layout) ReRunLog(name string) string {
	return filepath.Join(l.Home, "Library", "Logs", name+".log")
}
