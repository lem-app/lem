// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

type UninstallOptions struct {
	Yes           bool
	PurgeState    bool
	DisableLinger bool
	// Neither: asked at a terminal; with Yes or without a terminal the machine stays.
	RemoveFromAccount, KeepInAccount bool
}

const LeaveQuestion = "Remove this machine, and any copy of it, from your Lem account too?"

// Never deletes recursively; the state directory is kept, or renamed with --purge-state, never deleted.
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
	warning := "This stops and disables lem-engine.service, and stops the terminal holder the engine started (lem-pty-holder.service), which ends every terminal."
	if in.Layout.darwin() {
		warning = "This boots out the LaunchAgent gg.lem.engine and the terminal holder the engine started (gg.lem.holder), which ends every terminal."
	}
	if _, err := os.Lstat(filepath.Join(in.Layout.UnitDir(), in.Layout.tmuxUnit())); err == nil {
		warning += " It also stops " + in.Layout.tmuxUnit() + ", the terminal server of an earlier version, ending the shells still open in it, and removes the files lem install wrote for it."
	}
	if inside {
		warning += " You are typing in a Lem terminal: if this machine is reachable only through Lem, this removes that access."
	} else {
		warning += " If this machine is reachable only through Lem, this removes that access."
	}
	for _, a := range in.placedAgents().All() {
		if at := a.Place(); at != "" {
			warning += " It also takes Lem's plugin out of " + whereIn(a, at) + "."
		}
	}
	in.say("%s", warning)
	if !opt.Yes {
		if !in.Prompt.Interactive() {
			return refuse(ErrNotConfirmed, "not uninstalled: there is no terminal here to ask on", "to uninstall without a terminal: lem uninstall --yes")
		}
		ok, err := in.Prompt.Confirm("Uninstall Lem?")
		if err != nil {
			return err
		}
		if !ok {
			return refuse(ErrNotConfirmed, "not uninstalled", "")
		}
	}
	cp, account := in.account()
	leave := cp != "" && opt.RemoveFromAccount
	if cp != "" && !opt.Yes && !opt.RemoveFromAccount && !opt.KeepInAccount {
		var err error
		if leave, err = in.Prompt.ConfirmDefaultYes(LeaveQuestion); err != nil {
			return err
		}
	}
	purge := false
	if opt.PurgeState {
		in.say("--purge-state renames the engine's state directory %s aside. Nothing is deleted: the device private key stays on disk in the renamed directory until you delete it.", in.Layout.StateDir())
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
		// How it ends is told where the re-run writes, not on this terminal, which ends with it.
		if leave {
			args = append(args, "--remove-from-account")
			in.say("If this machine is still at %s/machines once Lem is uninstalled, remove it there.", cp)
		} else if account != "" {
			in.say("%s", account)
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
		if leave {
			account = in.leaveAccount(ctx, cp)
		}
		return in.finish(purge, account)
	}
	if err != nil {
		return err
	}
	defer s.close()

	units := []string{in.Layout.engineUnit()}
	if s.tmuxUnitPlaced() {
		units = append(units, in.Layout.tmuxUnit())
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
	in.stopHolder(ctx)
	if err := in.step("stopped"); err != nil {
		return err
	}
	// With the engine stopped, which would take its removal for the owner's, and with the state
	// directory and a private CA still in place.
	if leave {
		account = in.leaveAccount(ctx, cp)
	}
	in.removeAgentPlugins()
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
	return in.finish(purge, account)
}

func (in *Installer) finish(purge bool, account string) error {
	err := in.purge(purge)
	if account != "" {
		in.say("%s", account)
	}
	return err
}

func stillInAccount(is, cp string) string {
	return "This machine " + is + " in your Lem account. To remove it, and any copy of it: " + cp + "/machines"
}

// The control plane that lists this machine, "" when none does, and what uninstalling leaves to
// say of that. Read before the state directory is renamed.
func (in *Installer) account() (cp, note string) {
	cp, err := in.enrolledTo()
	switch {
	case in.revokedOnDisk():
		return "", ""
	case err != nil:
		return "", fmt.Sprintf("This machine may still be in your Lem account: its enrollment cannot be read (%v). To remove it, and any copy of it: Machines in the dashboard.", err)
	case cp == "":
		return "", ""
	}
	return cp, stillInAccount("is still", cp)
}

func (in *Installer) leaveAccount(ctx context.Context, cp string) (note string) {
	err := in.Leave(ctx)
	if err == nil {
		in.say("Removed from your Lem account.")
		return ""
	}
	in.say("Asking Lem to remove this machine failed: %v", err)
	if errors.Is(err, ErrLeaveUnanswered) {
		return stillInAccount("may still be", cp)
	}
	return stillInAccount("is still", cp)
}

func (s *session) removeAll() (kept int, err error) {
	in, l := s.in, s.in.Layout
	count := func(k bool, err error) error {
		if k {
			kept++
		}
		return err
	}
	if bd, err := openDir(l.BinDir()); err == nil {
		err = count(s.removeLink(bd, "lem", func(t string) bool { return isUnder(t, l.Lib()) }))
		bd.close()
		if err != nil {
			return kept, err
		}
	}
	if err := l.removeOpener(s.lib); err != nil {
		return kept, err
	}
	for _, f := range []struct{ dir, name string }{
		{l.UnitDir(), l.engineUnit()}, {l.UnitDir(), l.tmuxUnit()}, {l.ConfDir(), tmuxConf}, {l.ConfDir(), caFile},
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
	// What an earlier version's terminal server left (tmux.go).
	if err := s.removeTmuxRun(); err != nil {
		return kept, err
	}
	if err := s.removeHolderDir(); err != nil {
		return kept, err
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
	s.forgetReconnect()
	// The engine wrote it, so it has no recorded hash.
	if st, ok, _ := s.lib.lstat(stoppedName); ok && st.Mode&unix.S_IFMT == unix.S_IFREG {
		if err := s.lib.unlink(stoppedName); err != nil {
			return kept, err
		}
	}
	// What an engine that was killed left in its own directory, which then would not go.
	if l.darwin() {
		if d, err := s.lib.sub(runDir); err == nil {
			d.dropSockets(agentSock, openSock, connectSock)
			if services, err := d.sub(servicesDir); err == nil {
				machines, _ := services.names()
				for _, machine := range machines {
					if m, err := services.sub(machine); err == nil {
						socks, _ := m.names()
						m.dropSockets(socks...)
						m.close()
						_, _ = services.rmdir(machine)
					}
				}
				services.close()
				_, _ = d.rmdir(servicesDir)
			}
			d.close()
		}
	}
	// Reached from the library's descriptor one component at a time without following a symlink,
	// so a hostile record naming Lib/x/y with Lib/x a symlink to HOME reaches nothing outside.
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

// After the engine, which would start the next holder. The engine started this one and
// nothing enabled it, so there is nothing to disable: a transient unit ends with its stop, and
// the launchd job's description is the holder directory's, removed with it. A holder that
// ended by itself is still loaded under launchd, and is booted out as well.
func (in *Installer) stopHolder(ctx context.Context) {
	u := in.Layout.holderUnit()
	if st, err := in.Systemd.Show(ctx, u); err == nil && st.LoadState == "not-found" {
		return
	}
	if err := in.Systemd.Stop(ctx, u); err != nil {
		in.say("note: the terminal holder was not stopped (%v); stop it with: %s", err, in.Layout.HolderStopCommand())
	}
}

// The holder made its directory, its lock and its socket, and the engine the job's
// description, so none has a recorded hash: each is removed only if it is what the holder or
// the engine would have left there, in a directory that is this user's alone. A holder that
// still runs holds the lock, and then nothing is touched.
func (s *session) removeHolderDir() error {
	l := s.in.Layout
	hd := l.HolderDir()
	if hd == "" {
		return nil
	}
	var parent *dir
	var err error
	if l.darwin() {
		parent, err = s.lib.sub(runDir)
	} else {
		parent, err = openDir(filepath.Dir(hd))
	}
	if err != nil {
		return nil
	}
	defer parent.close()
	name := filepath.Base(hd)
	d, err := parent.sub(name)
	if err != nil {
		if _, there, _ := parent.lstat(name); there {
			s.in.say("kept %s: it is not a directory the holder made", hd)
		}
		return nil
	}
	defer d.close()
	removeLock := false
	var st unix.Stat_t
	if err := unix.Fstat(d.fd(), &st); err != nil || int(st.Uid) != os.Geteuid() || st.Mode&0o077 != 0 {
		s.in.say("kept %s: it is not the holder's (a directory of this user with mode 0700), so the installer leaves it", hd)
		return nil
	}
	if lst, ok, _ := d.lstat(holderLock); ok && lst.Mode&unix.S_IFMT == unix.S_IFREG {
		fd, err := unix.Openat(d.fd(), holderLock, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			s.in.say("kept %s: %s: %v", hd, holderLock, err)
			return nil
		}
		defer unix.Close(fd)
		if err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
			s.in.say("kept %s: a terminal holder still runs and holds it; stop it (%s), then run lem uninstall again", hd, l.HolderStopCommand())
			return nil
		}
		// Held from here to the end, and the lock's own file goes last: a holder that
		// something starts meanwhile cannot take the directory while its socket is removed.
		removeLock = lst.Size == 0
	}
	if st, ok, _ := d.lstat(holderSock); ok && st.Mode&unix.S_IFMT == unix.S_IFSOCK {
		if err := d.unlink(holderSock); err != nil {
			return err
		}
	}
	if l.darwin() {
		for _, n := range []string{plistHolder, plistHolder + ".new"} {
			if st, ok, _ := d.lstat(n); ok && st.Mode&unix.S_IFMT == unix.S_IFREG && int(st.Uid) == os.Geteuid() {
				if err := d.unlink(n); err != nil {
					return err
				}
			}
		}
	}
	if removeLock {
		if err := d.unlink(holderLock); err != nil {
			return err
		}
	}
	if gone, err := parent.rmdir(name); err != nil {
		s.in.say("note: %v", err)
	} else if !gone {
		s.in.say("kept %s: it holds files the holder did not make", hd)
	}
	return nil
}

// The names an engine from before the holder gave its copy FIFOs.
var copyFIFORE = regexp.MustCompile(`^[0-9a-f]{16}$`)

// An engine still running (started by hand) holds the directory's flock, and then nothing is
// touched. A symlink is not followed, and anything unexpected is kept.
func (s *session) removeCopyFIFOs(rd *dir) error {
	cd, err := rd.sub(copyFIFODir)
	if err != nil {
		return nil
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

// In a transient unit outside the engine's and the holder's, so stopping them does not kill it half-way.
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
		// launchd kills only the stopped job's process group, so the setsid re-run survives.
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
