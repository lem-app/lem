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
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/release"
)

// UninstallOptions are `lem uninstall`'s flags.
type UninstallOptions struct {
	Yes           bool // --yes: the confirmation, for a non-interactive run
	PurgeState    bool // --purge-state: rename the state directory aside (a second confirmation)
	DisableLinger bool // --disable-linger: only if this installer enabled it
}

// Uninstall is `lem uninstall` (ADR-0005 §6.8). It stops and disables both
// units, then deletes only paths in a set the code computes (the fixed
// names, and inside version directories only allowlisted names),
// intersected with install.json, and only those that are ours. It never
// deletes a directory recursively; a directory goes only if empty and
// recorded as made here. The state directory is kept, or with
// --purge-state renamed, never deleted.
func (in *Installer) Uninstall(ctx context.Context, opt UninstallOptions) error {
	if in.EUID == 0 {
		return refuse(ErrRoot, "lem uninstall refuses to run as root", "run it as the user Lem is installed for")
	}
	if err := in.Layout.check(); err != nil {
		return err
	}
	if in.Layout.darwin() && opt.DisableLinger {
		return refuse(ErrNotOnMacOS, "--disable-linger: macOS has no linger, and Lem never enabled any", "run lem uninstall without it")
	}
	inside := in.insideLem(ctx)
	warning := "This stops and disables lem-engine.service and lem-tmux.service. Stopping lem-tmux.service ends every terminal."
	if in.Layout.darwin() {
		warning = "This boots out the LaunchAgents gg.lem.engine and gg.lem.tmux. Stopping gg.lem.tmux ends every terminal."
	}
	if inside {
		warning += " You are typing in a Lem terminal: if this machine is reachable only through Lem, this removes that access."
	} else {
		warning += " If this machine is reachable only through Lem, this removes that access."
	}
	in.say("%s", warning)
	if !opt.Yes {
		ok, err := in.Prompt.Confirm("Uninstall Lem?")
		if err != nil {
			return err
		}
		if !ok {
			return refuse(ErrNotConfirmed, "not uninstalled", "to uninstall without a terminal: lem uninstall --yes")
		}
	}
	purge := false
	if opt.PurgeState {
		in.say("--purge-state renames the engine's state directory %s aside. Remove this machine in the dashboard first. Nothing is deleted: the device private key stays on disk in the renamed directory until you delete it.", in.Layout.StateDir())
		if opt.Yes && !in.Prompt.Interactive() {
			purge = true
		} else {
			ok, err := in.Prompt.Confirm("Rename the state directory aside?")
			if err != nil {
				return err
			}
			purge = ok
		}
	}
	if inside {
		args := []string{"uninstall", "--yes"}
		if purge {
			args = append(args, "--purge-state")
		}
		if opt.DisableLinger {
			args = append(args, "--disable-linger")
		}
		return in.reRun(ctx, "", args)
	}

	if fi, err := os.Lstat(in.Layout.Lib()); err == nil && fi.Mode()&os.ModeSymlink != 0 {
		return refuse(ErrNotOurs, in.Layout.Lib()+" is a symlink, not the installer's directory; nothing was removed",
			"look at where it points; the installer never follows a symlink it did not make")
	}
	s, err := in.open(ctx, false, true)
	if errors.Is(err, ErrNotInstalled) {
		in.say("lem is not installed here (%s does not exist); nothing to remove", in.Layout.Lib())
		return in.purge(purge)
	}
	if err != nil {
		return err
	}
	defer s.close()

	units := []string{in.Layout.engineUnit(), in.Layout.tmuxUnit()}
	if s.legacyPresent() {
		// A machine installed before v0.1.4 that the installer never ran on
		// since (legacy.go; delete after v0.2): its engine unit has the old
		// name.
		units = append([]string{in.Layout.legacyEngineUnit()}, units...)
	}
	for _, u := range units {
		if err := in.Systemd.DisableNow(ctx, u); err != nil {
			if in.Layout.darwin() {
				in.say("note: launchctl bootout %s: %v", u, err)
			} else {
				in.say("note: systemctl --user disable --now %s: %v", u, err)
			}
		}
	}
	if err := in.step("stopped"); err != nil {
		return err
	}
	kept, err := s.removeAll()
	if err != nil {
		return err
	}
	if err := in.Systemd.DaemonReload(ctx); err != nil {
		in.say("note: systemctl --user daemon-reload: %v", err)
	}
	if s.rec.Linger {
		yes := opt.DisableLinger
		if !yes {
			if yes, err = in.Prompt.Confirm("This installer enabled linger. Disable it (loginctl disable-linger)?"); err != nil {
				return err
			}
		}
		if yes {
			if err := in.Systemd.SetLinger(ctx, false); err != nil {
				in.say("loginctl disable-linger failed: %v", err)
			}
		}
	}
	if kept > 0 {
		in.say("Lem is uninstalled; %d path(s) the installer did not write, or that changed since, were kept (listed above).", kept)
	} else {
		in.say("Lem is uninstalled.")
	}
	return in.purge(purge)
}

// removeAll deletes the computed set ∩ install.json ∩ ours, then the
// record, the lock and the recorded empty directories, deepest first.
func (s *session) removeAll() (kept int, err error) {
	in, l := s.in, s.in.Layout
	count := func(k bool, err error) error {
		if k {
			kept++
		}
		return err
	}
	// ~/.local/bin/lem: only a symlink into the library directory.
	if bd, err := openDir(l.BinDir()); err == nil {
		err = count(s.removeLink(bd, "lem", func(t string) bool { return isUnder(t, l.Lib()) }))
		bd.close()
		if err != nil {
			return kept, err
		}
	}
	for _, f := range []struct{ dir, name string }{
		{l.UnitDir(), l.engineUnit()}, {l.UnitDir(), l.tmuxUnit()}, {l.ConfDir(), tmuxConf}, {l.ConfDir(), caFile},
		{l.UnitDir(), l.legacyEngineUnit()}, // legacy.go: the pre-v0.1.4 name, delete after v0.2
	} {
		d, err := openDir(f.dir)
		if err != nil {
			continue
		}
		err = count(s.removeOurs(d, f.name))
		d.close()
		if err != nil {
			return kept, err
		}
	}
	for _, n := range []string{currentLink, previousLink} {
		if err := count(s.removeLink(s.lib, n, release.IsVersionDir)); err != nil {
			return kept, err
		}
	}
	// macOS: the tmux socket, only if it is a socket (tmux made it, so it
	// has no recorded hash; a graceful stop leaves it behind), and the
	// engine's copy FIFO directory (removeCopyFIFOs). run/ itself goes
	// with the recorded directories below, if empty.
	if l.darwin() {
		if rd, err := s.lib.sub(runDir); err == nil {
			if st, ok, _ := rd.lstat(tmuxSock); ok && st.Mode&unix.S_IFMT == unix.S_IFSOCK {
				if err := rd.unlink(tmuxSock); err != nil {
					rd.close()
					return kept, err
				}
			}
			err := s.removeCopyFIFOs(rd)
			rd.close()
			if err != nil {
				return kept, err
			}
		}
	}
	names, err := s.lib.names()
	if err != nil {
		return kept, err
	}
	slices.Sort(names)
	for _, n := range names {
		switch {
		case release.IsVersionDir(n):
			if err := s.removeVersion(n); err != nil {
				return kept, err
			}
		case stagingRE.MatchString(n):
			d, err := s.lib.sub(n)
			if err != nil {
				continue
			}
			if err := s.removeStagingDir(d, n); err != nil {
				return kept, err
			}
		}
	}
	if s.rec.Schema == RecordSchema {
		if err := s.lib.unlink(tmpName(recordName)); err != nil {
			return kept, err
		}
		if err := s.lib.unlink(recordName); err != nil {
			return kept, err
		}
	}
	if st, ok, _ := s.lib.lstat(lockName); ok && st.Mode&unix.S_IFMT == unix.S_IFREG && st.Size == 0 {
		_ = s.lib.unlink(lockName)
	}
	s.removeLegacyMarker() // legacy.go: the pre-v0.1.4 marker, delete after v0.2
	s.forgetLegacyOn()     // legacy.go: a move from before v0.1.4 cut short, delete after v0.2
	// The engine's own marker (F9): it wrote it, so it has no recorded hash.
	if st, ok, _ := s.lib.lstat(stoppedName); ok && st.Mode&unix.S_IFMT == unix.S_IFREG {
		if err := s.lib.unlink(stoppedName); err != nil {
			return kept, err
		}
	}
	// Recorded directories, deepest first, only if empty. A directory
	// inside the library is reached from the library's descriptor one
	// component at a time without following a symlink (a hostile record
	// naming Lib/x/y with Lib/x a symlink to HOME reaches nothing outside);
	// anything else must be exactly one of the layout's computed
	// directories.
	computed := l.createdDirs()
	dirs := slices.Clone(s.rec.Dirs)
	slices.SortFunc(dirs, func(a, b string) int { return len(b) - len(a) })
	for _, p := range dirs {
		var parent *dir
		rel, err := filepath.Rel(l.Lib(), p)
		switch {
		case err == nil && rel != "." && filepath.IsLocal(rel):
			parent = s.walk(filepath.Dir(rel))
		case slices.Contains(computed, p):
			parent, _ = openDir(filepath.Dir(p))
		}
		if parent == nil {
			continue
		}
		if st, ok, _ := parent.lstat(filepath.Base(p)); ok && st.Mode&unix.S_IFMT == unix.S_IFDIR {
			if _, err := parent.rmdir(filepath.Base(p)); err != nil {
				in.say("note: %v", err)
			}
		}
		parent.close()
	}
	if _, err := os.Lstat(l.Lib()); err == nil {
		in.say("kept %s: it still holds files the installer did not write", l.Lib())
	}
	return kept, nil
}

// copyFIFORE is the name the engine gives a copy FIFO: a 16-hex-digit
// token (tmux newCopyToken; TestCopyFIFOShape pins it there).
var copyFIFORE = regexp.MustCompile(`^[0-9a-f]{16}$`)

// removeCopyFIFOs removes run/copy, the directory the engine makes at its
// start for its program-copy FIFOs (darwin): the FIFOs in it named as the
// engine names them, then the directory if that left it empty. Without
// this, every uninstall after an engine ran keeps run/ and the library.
// A symlink there is not followed, and anything else in it is kept (and
// with it the directory and the library, which removeAll then reports).
// The directory must be what the engine itself accepts (copyLockDir): a
// directory of this user with no group or other bits. The jobs are booted
// out by now; an engine process that still runs (one started by hand)
// holds the directory's flock, and then nothing in it is touched.
func (s *session) removeCopyFIFOs(rd *dir) error {
	cd, err := rd.sub(copyFIFODir)
	if err != nil {
		return nil // none, or not a real directory: left as it is
	}
	defer cd.close()
	var st unix.Stat_t
	if err := unix.Fstat(cd.fd(), &st); err != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR ||
		int(st.Uid) != os.Geteuid() || st.Mode&0o077 != 0 {
		s.in.say("kept %s: it is not the engine's (a directory of this user with mode 0700), so the installer leaves it", cd.path)
		return nil
	}
	if err := unix.Flock(cd.fd(), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		if errors.Is(err, unix.EWOULDBLOCK) {
			s.in.say("kept %s: an engine process still runs and holds it; stop that process, then run lem uninstall again", cd.path)
		} else {
			s.in.say("kept %s: lock: %v", cd.path, err)
		}
		return nil
	}
	names, err := cd.names()
	if err != nil {
		return nil
	}
	for _, n := range names {
		if st, ok, _ := cd.lstat(n); ok && st.Mode&unix.S_IFMT == unix.S_IFIFO && copyFIFORE.MatchString(n) {
			if err := cd.unlink(n); err != nil {
				return err
			}
		}
	}
	if gone, err := rd.rmdir(copyFIFODir); err != nil {
		s.in.say("note: %v", err)
	} else if !gone {
		s.in.say("kept %s: it holds files the engine did not make", cd.path)
	}
	return nil
}

// walk opens rel (a relative directory path inside the library) from the
// library's descriptor, never following a symlink; nil if it cannot.
func (s *session) walk(rel string) *dir {
	d, err := s.lib.sub(".")
	if err != nil {
		return nil
	}
	if rel == "." {
		return d
	}
	for _, c := range strings.Split(rel, string(filepath.Separator)) {
		next, err := d.sub(c)
		d.close()
		if err != nil {
			return nil
		}
		d = next
	}
	return d
}

// purge renames the state directory to lem.purged-<UTC time> beside it and
// prints the path; it deletes nothing (§6.8).
func (in *Installer) purge(yes bool) error {
	if !yes {
		return nil
	}
	sd := in.Layout.StateDir()
	fi, err := os.Lstat(sd)
	if errors.Is(err, os.ErrNotExist) {
		in.say("no state directory at %s; nothing to rename", sd)
		return nil
	}
	if err != nil {
		return err
	}
	if !fi.IsDir() {
		return refuse(ErrNotOurs, sd+" is not a directory; it was left alone", "")
	}
	parent, err := openDir(filepath.Dir(sd))
	if err != nil {
		return err
	}
	defer parent.close()
	name := "lem.purged-" + in.Clock.Now().UTC().Format("20060102T150405Z")
	if _, ok, _ := parent.lstat(name); ok {
		return refuse(ErrNotOurs, parent.join(name)+" already exists", "run it again in a second")
	}
	if err := unix.Renameat(parent.fd(), filepath.Base(sd), parent.fd(), name); err != nil {
		return fmt.Errorf("install: rename %s: %w", sd, err)
	}
	_ = parent.sync()
	in.say("The state directory is now %s. It still holds the device private key; delete it yourself when you are sure.", parent.join(name))
	return nil
}

// reRun asks its question (if any) here, then re-runs the command in a
// transient unit outside lem-tmux.service and lem-engine.service, so that
// stopping them does not kill it half-way (§6.7).
func (in *Installer) reRun(ctx context.Context, warning string, args []string) error {
	if warning != "" {
		in.say("%s", warning)
		ok, err := in.Prompt.Confirm("Continue?")
		if err != nil {
			return err
		}
		if !ok {
			return refuse(ErrNotConfirmed, "not confirmed; nothing changed", "")
		}
	}
	unit := fmt.Sprintf("lem-%s-%d", args[0], in.Clock.Now().Unix())
	if in.Layout.darwin() {
		// macOS (ADR-0008 §6.1): no transient unit; the command is re-run
		// in its own session (setsid), its output to a log file. launchd
		// kills only the stopped job's process group, so it survives.
		log := in.Layout.ReRunLog(unit)
		if err := in.Systemd.RunTransient(ctx, unit, append([]string{in.Self}, args...)); err != nil {
			return fmt.Errorf("install: the re-run outside this terminal: %w", err)
		}
		in.say("You are in a Lem terminal, so this continues outside it, detached from this terminal. Its output goes to %s; follow it with:\n  tail -f %s", log, shellQuote(log))
		return nil
	}
	if err := in.Systemd.RunTransient(ctx, unit, append([]string{in.Self}, args...)); err != nil {
		return fmt.Errorf("install: systemd-run --user: %w", err)
	}
	in.say("You are in a Lem terminal, so this continues outside it, in the transient unit %s. Follow it with:\n  journalctl --user -u %s -f", unit, unit)
	return nil
}
