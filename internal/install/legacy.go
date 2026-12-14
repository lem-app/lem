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

// Retires the pre-v0.1.4 names (the engine was called the agent). A version from before v0.1.4 is never
// a rollback target: its templates carry the old names and its engine dials an endpoint no longer served.

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/release"
)

const (
	legacyUnitEngine  = "lem-agent.service"
	legacyEngineLabel = "gg.lem.agent"
	legacyStoppedName = "agent-stopped-itself"
	legacyPlistEngine = legacyEngineLabel + ".plist"
	// A Lem name, not an old one: the installer writes it.
	legacyOnName = "engine-on-before-v0.1.4"
)

func (l Layout) legacyEngineUnit() string {
	if l.darwin() {
		return legacyPlistEngine
	}
	return legacyUnitEngine
}

func (s *session) legacyPresent() bool {
	_, err := os.Lstat(filepath.Join(s.in.Layout.UnitDir(), s.in.Layout.legacyEngineUnit()))
	return err == nil
}

// A changed old unit file or drop-ins are the user's: left in place they would start the old engine beside
// the new one, or the new one would run without them, so the run is refused.
func (s *session) legacyCheck() error {
	if !s.in.Layout.darwin() {
		dropins := filepath.Join(s.in.Layout.UnitDir(), legacyUnitEngine+".d")
		if _, err := os.Lstat(dropins); err == nil {
			to := filepath.Join(s.in.Layout.UnitDir(), unitEngine+".d")
			return refuse(ErrNotOurs, fmt.Sprintf("%s holds drop-ins for %s, the engine's unit from before v0.1.4 (Lem Engine was called the agent). "+
				"The engine's unit is now %s, and those drop-ins would no longer apply", dropins, legacyUnitEngine, unitEngine),
				"move it to "+to+" (mv "+dropins+" "+to+"), check that what it sets still applies, then run the installer again; nothing was changed")
		}
	}
	if !s.legacyPresent() {
		return nil
	}
	d, err := openDir(s.in.Layout.UnitDir())
	if err != nil {
		return err
	}
	defer d.close()
	name := s.in.Layout.legacyEngineUnit()
	st, _, err := d.lstat(name)
	if err != nil {
		return err
	}
	if st.Mode&unix.S_IFMT == unix.S_IFREG {
		b, _, err := d.readFile(name, maxFile)
		if err != nil {
			return err
		}
		if s.rec.hasHash(d.join(name), sum(b)) {
			return nil
		}
	}
	return refuse(ErrNotOurs, fmt.Sprintf("%s is the engine's unit from before v0.1.4 (Lem Engine was called the agent), and it is not the file lem install wrote: it was changed since. "+
		"%s replaces it, and the installer removes only its own files", d.join(name), s.in.Layout.engineUnit()),
		"move "+d.join(name)+" out of "+d.path+" (stop it first: "+s.legacyStopHint()+"), then run the installer again; nothing was changed")
}

func (s *session) legacyStopHint() string {
	if s.in.Layout.darwin() {
		return "launchctl bootout gui/$(id -u)/" + legacyEngineLabel
	}
	return "systemctl --user disable --now " + legacyUnitEngine
}

// "It was on" is written to Lib before the old unit stops, so a run killed before the new engine starts
// still knows to start it. A file, not a field: install.json refuses unknown members.
func (s *session) retireLegacy() (on, present bool, err error) {
	in, l := s.in, s.in.Layout
	s.removeLegacyMarker()
	recorded := s.legacyOnRecorded()
	if !s.legacyPresent() {
		return recorded, false, nil
	}
	name := l.legacyEngineUnit()
	u, err := in.Systemd.Show(s.ctx, name)
	if err != nil {
		return false, true, err
	}
	on = legacyOn(l, u) || recorded
	if on && !recorded {
		if err := s.lib.writeAtomic(legacyOnName, nil, 0o600); err != nil {
			return false, true, err
		}
		if err := in.step("legacy on recorded"); err != nil {
			return on, true, err
		}
	}
	if l.darwin() {
		in.say("Lem Engine was called the agent before v0.1.4: booting out %s and removing its plist; %s replaces it.", legacyEngineLabel, EngineLabel)
	} else {
		in.say("Lem Engine was called the agent before v0.1.4: stopping and disabling %s and removing it; %s replaces it.", legacyUnitEngine, unitEngine)
	}
	if err := in.Systemd.DisableNow(s.ctx, name); err != nil {
		return false, true, fmt.Errorf("install: stopping %s: %w", name, err)
	}
	if err := in.step("legacy stopped"); err != nil {
		return on, true, err
	}
	d, err := openDir(l.UnitDir())
	if err != nil {
		return false, true, err
	}
	defer d.close()
	if _, err := s.removeOurs(d, name); err != nil {
		return false, true, err
	}
	if err := in.step("legacy removed"); err != nil {
		return on, true, err
	}
	if err := in.Systemd.DaemonReload(s.ctx); err != nil {
		return false, true, err
	}
	return on, true, in.step("legacy retired")
}

// macOS: loaded; a job turned off in Login Items is not.
func legacyOn(l Layout, u UnitStatus) bool {
	if l.darwin() {
		return u.LoadState == "loaded"
	}
	return u.ActiveState == "active" || u.ActiveState == "activating" || u.UnitFileState == "enabled"
}

func (s *session) legacyOnRecorded() bool {
	st, ok, _ := s.lib.lstat(legacyOnName)
	return ok && st.Mode&unix.S_IFMT == unix.S_IFREG
}

func (s *session) forgetLegacyOn() {
	if !s.legacyOnRecorded() {
		return
	}
	if err := s.lib.unlink(legacyOnName); err != nil {
		s.in.say("note: could not remove %s: %v", s.lib.join(legacyOnName), err)
	}
}

func (s *session) legacyOff(u UnitStatus) bool {
	if !s.in.Layout.darwin() || u.LoadState == "loaded" {
		return false
	}
	st, ok, _ := s.lib.lstat(legacyStoppedName)
	return !ok || st.Mode&unix.S_IFMT != unix.S_IFREG
}

// The engine wrote it, so it has no recorded hash.
func (s *session) removeLegacyMarker() {
	if st, ok, _ := s.lib.lstat(legacyStoppedName); ok && st.Mode&unix.S_IFMT == unix.S_IFREG {
		if err := s.lib.unlink(legacyStoppedName); err != nil {
			s.in.say("note: could not remove %s: %v", s.lib.join(legacyStoppedName), err)
		}
	}
}

func (s *session) legacyVersion(v string) bool {
	vd, err := s.lib.sub(v)
	if err != nil {
		return false
	}
	defer vd.close()
	ud, err := vd.sub("units")
	if err != nil {
		return false
	}
	defer ud.close()
	_, newOK, _ := ud.lstat(s.in.Layout.engineUnit())
	_, oldOK, _ := ud.lstat(s.in.Layout.legacyEngineUnit())
	return oldOK && !newOK
}

const legacyLikelyCause = "The likely cause: the control plane has not been upgraded to v0.1.4 yet"

func legacyResultSettled(l Layout, h Host, result, cur string, enginePID int) bool {
	if !strings.Contains(result, reasonNotConnected) || !strings.Contains(result, legacyLikelyCause) {
		return false
	}
	if enginePID <= 0 || !release.IsVersionDir(cur) {
		return false
	}
	st, ok := (&Installer{Layout: l}).status()
	if !ok || st.PID != enginePID || st.Control != "connected" {
		return false
	}
	exe, err := h.Exe(enginePID)
	return err == nil && isUnder(exe, existingReal(filepath.Join(l.Lib(), cur)))
}

func (s *session) clearSettledLegacyResult() error {
	if s.rec.Result == "" {
		return nil
	}
	u, err := s.in.Systemd.Show(s.ctx, s.in.Layout.engineUnit())
	if err != nil {
		return nil
	}
	cur, err := s.versionLink(currentLink)
	if err != nil || !legacyResultSettled(s.in.Layout, s.in.Host, s.rec.Result, cur, u.MainPID) {
		return nil
	}
	s.rec.Result = ""
	return s.save()
}

func legacyNoRollback(kind error, v string) error {
	return refuse(kind, fmt.Sprintf("version %s is from before v0.1.4 (Lem Engine was called the agent): its units carry the old names and its engine cannot connect to a v0.1.4 control plane, so lem does not roll back to it", v),
		"install the version you want with the installer")
}
