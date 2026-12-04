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

// This file removes the pre-v0.1.4 names; delete it after v0.2.
//
// Until v0.1.4 Lem Engine was called the agent, and an installed machine
// carries that name: the unit lem-agent.service (macOS: the job
// gg.lem.agent, its plist gg.lem.agent.plist), the "stopped itself"
// marker agent-stopped-itself in the library, and version directories
// whose units/ hold the old templates under the old names. v0.1.4's
// manifest is lem-release v2, which a v0.1.3 updater refuses, so the way
// up is the installer: this lem's `lem install` (or `lem update` run by
// this binary) finds the old unit, stops and disables it, removes its file
// (only the installer's own, by its recorded hash) and the marker, and
// then starts lem-engine.service. Everything else stays: the state
// directory (enrollment, device key, state.json, and on macOS the old
// agent.log, which is the engine's and so not the installer's to remove),
// install.json, the tmux unit and its terminals. A version from before
// v0.1.4 is never a rollback target: its templates carry the old names
// and its engine dials an endpoint the control plane no longer serves.

import (
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

const (
	legacyUnitEngine  = "lem-agent.service"    // the engine's systemd unit before v0.1.4
	legacyEngineLabel = "gg.lem.agent"         // its launchd label before v0.1.4
	legacyStoppedName = "agent-stopped-itself" // the marker's name before v0.1.4
	legacyPlistEngine = legacyEngineLabel + ".plist"
)

// legacyEngineUnit is the pre-v0.1.4 name of the engine's unit file.
func (l Layout) legacyEngineUnit() string {
	if l.darwin() {
		return legacyPlistEngine
	}
	return legacyUnitEngine
}

// legacyPresent reports the pre-v0.1.4 engine unit file in UnitDir.
func (s *session) legacyPresent() bool {
	_, err := os.Lstat(filepath.Join(s.in.Layout.UnitDir(), s.in.Layout.legacyEngineUnit()))
	return err == nil
}

// legacyCheck runs before an install or update changes anything: a
// pre-v0.1.4 engine unit file that is not the one the installer wrote (the
// user changed it) is not removed, and left in place it would start the
// old engine beside the new one (on macOS a placed plist loads at the next
// login). So the run is refused, with what to do. So is one with drop-ins
// for the old unit (lem-agent.service.d/, Linux): they are the user's
// changes to the engine, and lem-engine.service would run without them.
// launchd has nothing like a drop-in: a change to the old plist is a
// change to the file, which the recorded hash finds.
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

// retireLegacy stops and disables the pre-v0.1.4 engine unit, removes its
// file (legacyCheck has made sure it is the installer's) and the old
// marker, and reloads the manager. on reports whether the old engine was
// running or enabled, so that an update starts the new one in its place;
// present, whether there was an old unit file to retire. Without one it
// does nothing and calls nothing: an earlier run may have retired it and
// been killed before it started the new one (finishUpdate, legacyWasOn).
func (s *session) retireLegacy() (on, present bool, err error) {
	in, l := s.in, s.in.Layout
	s.removeLegacyMarker()
	if !s.legacyPresent() {
		return false, false, nil
	}
	name := l.legacyEngineUnit()
	u, err := in.Systemd.Show(s.ctx, name)
	if err != nil {
		return false, true, err
	}
	on = legacyOn(l, u)
	if l.darwin() {
		in.say("Lem Engine was called the agent before v0.1.4: booting out %s and removing its plist; %s replaces it.", legacyEngineLabel, EngineLabel)
	} else {
		in.say("Lem Engine was called the agent before v0.1.4: stopping and disabling %s and removing it; %s replaces it.", legacyUnitEngine, unitEngine)
	}
	if err := in.Systemd.DisableNow(s.ctx, name); err != nil {
		return false, true, fmt.Errorf("install: stopping %s: %w", name, err)
	}
	d, err := openDir(l.UnitDir())
	if err != nil {
		return false, true, err
	}
	defer d.close()
	if _, err := s.removeOurs(d, name); err != nil {
		return false, true, err
	}
	if err := in.Systemd.DaemonReload(s.ctx); err != nil {
		return false, true, err
	}
	return on, true, in.step("legacy retired")
}

// legacyOn: the pre-v0.1.4 engine is on, running or enabled (macOS:
// loaded; a job turned off in Login Items is not).
func legacyOn(l Layout, u UnitStatus) bool {
	if l.darwin() {
		return u.LoadState == "loaded"
	}
	return u.ActiveState == "active" || u.ActiveState == "activating" || u.UnitFileState == "enabled"
}

// legacyWasOn is retireLegacy's on for an update that an earlier run
// already took past it: that run retired the old unit and was killed
// before it started the new one, and nothing on disk says any more that
// the old engine was on. The update is from a version from before v0.1.4,
// the machine is enrolled, and the engine was not off when the update
// began (pending.EngineOff, read from the old job on macOS): then the old
// engine was on, as it is on every enrolled machine but one whose owner
// turned it off. (A pending field would say it exactly, but install.json
// is read with unknown members refused: a new field is a schema change.)
func (s *session) legacyWasOn(p *pending) (bool, error) {
	if p.EngineOff || !s.legacyVersion(p.From) {
		return false, nil
	}
	cp, err := s.in.enrolledTo()
	return cp != "", err
}

// legacyOff (macOS) is engineOff for the pre-v0.1.4 job: its plist is
// placed and it is not loaded, and the old engine did not stop itself
// (revoked): it is off in Login Items. Linux has no such switch.
func (s *session) legacyOff(u UnitStatus) bool {
	if !s.in.Layout.darwin() || u.LoadState == "loaded" {
		return false
	}
	st, ok, _ := s.lib.lstat(legacyStoppedName)
	return !ok || st.Mode&unix.S_IFMT != unix.S_IFREG
}

// removeLegacyMarker removes the old "stopped itself" marker: the job it
// spoke of is gone. The engine wrote it, so it has no recorded hash.
func (s *session) removeLegacyMarker() {
	if st, ok, _ := s.lib.lstat(legacyStoppedName); ok && st.Mode&unix.S_IFMT == unix.S_IFREG {
		if err := s.lib.unlink(legacyStoppedName); err != nil {
			s.in.say("note: could not remove %s: %v", s.lib.join(legacyStoppedName), err)
		}
	}
}

// legacyVersion reports a version directory from before v0.1.4: its
// units/ holds the old engine template and not the new one.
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

// legacyNoRollback is the refusal for a rollback to a version from before
// v0.1.4.
func legacyNoRollback(kind error, v string) error {
	return refuse(kind, fmt.Sprintf("version %s is from before v0.1.4 (Lem Engine was called the agent): its units carry the old names and its engine cannot connect to a v0.1.4 control plane, so lem does not roll back to it", v),
		"install the version you want with the installer")
}
