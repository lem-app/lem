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

// makeRunDir makes ~/.local/lib/lem/run, the tmux socket's directory
// (ADR-0008 §6.4), recorded as made, and checks it as the engine checks the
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

// ErrNotOnMacOS is the refusal of what macOS does not have: linger
// (ADR-0008 §6.3). Since phase 2, update, rollback and the detached re-run
// from a Lem terminal work on macOS as on Linux.
var ErrNotOnMacOS = errors.New("not on macOS")

// darwinLifetime replaces the linger question on macOS (ADR-0008 §6.3).
const darwinLifetime = "On macOS Lem runs while you are logged in to this Mac: a locked screen or a sleeping display is fine, a logout or a reboot stops the engine and ends every terminal until you log in again (macOS has no linger).\n" +
	"  A Mac that must come back by itself after a reboot needs automatic login for this user (System Settings > Users & Groups; macOS disables it while FileVault is on), and must not sleep.\n" +
	"  Reading ~/Documents, ~/Desktop or ~/Downloads from a Lem terminal may need Full Disk Access for tmux (System Settings > Privacy & Security), again after brew upgrade tmux; LAN-direct connections may wait for the Local Network question."

// darwinTerminalsPending is the "terminal server restart pending" note on
// macOS: a changed gg.lem.tmux.plist or tmux.conf is placed and not loaded
// (ADR-0008 §6.7); launchd reads it at the next login, or at once with lem
// update --restart-terminals, which boots gg.lem.tmux out and in.
func (in *Installer) darwinTerminalsPending() string {
	return "terminal server restart pending: gg.lem.tmux.plist or tmux.conf changed. It takes effect at your next login; to apply it now (this ends every terminal): lem update --restart-terminals"
}

// engineOff reports, on macOS, an engine the user turned off in System
// Settings > General > Login Items & Extensions (ADR-0008 §6.11, N4): its
// plist is in ~/Library/LaunchAgents, and the job is not loaded in the gui
// domain (u is its launchctl list row). The toggle unloads the job and
// marks its Background Task Management entry disallowed, and nothing that
// launchctl print-disabled shows; reading BTM needs an administrator
// (sfltool), so the plist and the row are what decide (owner's checks
// 2026-12-01, F7). A crashed or revoked engine stays loaded (KeepAlive
// respawns it); a fresh install, or a machine never enrolled, has no engine
// plist; gg.lem.tmux is not looked at. What it cannot tell apart is a job
// booted out some other way (launchctl bootout by hand, or a lem install
// killed between its bootout and its bootstrap): that reads as off too, and
// the message says what to do then. An engine that booted its own job out
// (revoked, F9) left its marker (StoppedItself): that is not off, and the
// job is started (which clears the marker, after this was read).
func (s *session) engineOff(u UnitStatus) bool {
	return s.in.Layout.darwin() && u.LoadState != "loaded" && s.enginePlistPlaced() && !StoppedItself(s.in.Layout)
}

// darwinEngineOff says that the engine was left off, once per run.
func (s *session) darwinEngineOff(v string) {
	if s.offSaid {
		return
	}
	s.offSaid = true
	s.in.say("Lem is turned off in System Settings > General > Login Items & Extensions (gg.lem.engine is not loaded), so the engine was not started and not health-checked: version %s is in place and starts when you turn \"lem\" back on there.\n"+
		"  If \"lem\" is already on there, the job was stopped another way (launchctl bootout): log out and in again, or turn \"lem\" off and on.", v)
}

// Ancestry is what the macOS Host adds for "inside Lem" (ADR-0008 §6.1,
// P2.3), read only through kern.proc. The installer asks for it with a type
// assertion, so the Linux Host and its fakes are unchanged.
type Ancestry interface {
	// Ancestors are this process's ancestors' PIDs, its parent first, up
	// to and not including launchd (PID 1).
	Ancestors() ([]int, error)
	// Detached reports a process that leads its own session and has no
	// controlling terminal: the setsid re-run of reRun, which neither a
	// pane's SIGHUP nor launchd's bootout of gg.lem.tmux reaches.
	Detached() bool
}

// insideLemDarwin: this process is a command typed in a Lem terminal, or
// run by the engine, so that booting gg.lem.tmux or gg.lem.engine out would
// end it half-way. That is so when tmux's TMUX names the Lem socket, or
// when an ancestor is either job's PID (the launchctl list row): TMUX can
// be unset or rewritten, ancestry cannot (review macos-installer-1, N5).
// The detached re-run is outside by construction, though its parent may
// still be alive in the pane for a moment. When the jobs or the ancestry
// cannot be read, the answer is "inside": the re-run outside is safe from
// anywhere, the stop of one's own terminal is not.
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
	// The engine's job before v0.1.4 too, on a machine not yet moved
	// (legacy.go; delete after v0.2).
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

// ReRunLog is where the detached re-run of a command typed in a Lem
// terminal writes its output on macOS (there is no journal): the user's
// ~/Library/Logs, which nothing of Lem's removes, so the log of an
// uninstall outlives it.
func (l Layout) ReRunLog(name string) string {
	return filepath.Join(l.Home, "Library", "Logs", name+".log")
}
