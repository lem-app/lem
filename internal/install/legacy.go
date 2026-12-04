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
	"strings"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/release"
)

const (
	legacyUnitEngine  = "lem-agent.service"    // the engine's systemd unit before v0.1.4
	legacyEngineLabel = "gg.lem.agent"         // its launchd label before v0.1.4
	legacyStoppedName = "agent-stopped-itself" // the marker's name before v0.1.4
	legacyPlistEngine = legacyEngineLabel + ".plist"
	// legacyOnName records in Lib that the pre-v0.1.4 engine was on: see
	// retireLegacy. A Lem name, not an old one: the installer writes it.
	legacyOnName = "engine-on-before-v0.1.4"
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
// present, whether there was an old unit file to retire.
//
// Once the old unit is stopped and disabled nothing in systemd or launchd
// says any more that it was on, and a run killed from there until the new
// engine has started would leave the machine without an engine. So "it
// was on" is written to Lib (legacyOnName) before the old unit is stopped,
// and stays until the new engine has started (forgetLegacyOn): a later
// install or update reads it here, with or without the old unit file. A
// file in Lib rather than a pending field: install.json is read with
// unknown members refused, so a new field is a schema change. Each call
// that changes something is followed by a step, for the tests that kill a
// run at every step (TestLegacyKilledRuns).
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

// legacyOn: the pre-v0.1.4 engine is on, running or enabled (macOS:
// loaded; a job turned off in Login Items is not).
func legacyOn(l Layout, u UnitStatus) bool {
	if l.darwin() {
		return u.LoadState == "loaded"
	}
	return u.ActiveState == "active" || u.ActiveState == "activating" || u.UnitFileState == "enabled"
}

// legacyOnRecorded reports retireLegacy's record that the old engine was
// on, read as a regular file.
func (s *session) legacyOnRecorded() bool {
	st, ok, _ := s.lib.lstat(legacyOnName)
	return ok && st.Mode&unix.S_IFMT == unix.S_IFREG
}

// forgetLegacyOn removes that record once the new engine has started (or
// was left off on purpose): from then on lem-engine.service (gg.lem.engine)
// carries the state itself.
func (s *session) forgetLegacyOn() {
	if !s.legacyOnRecorded() {
		return
	}
	if err := s.lib.unlink(legacyOnName); err != nil {
		s.in.say("note: could not remove %s: %v", s.lib.join(legacyOnName), err)
	}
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

// legacyLikelyCause names, in the floor refusal over a version from before
// v0.1.4, why the new engine did not connect (update.go, rollback).
const legacyLikelyCause = "The likely cause: the control plane has not been upgraded to v0.1.4 yet"

// legacyResultSettled reports install.json's Result that lem status no
// longer shows: the floor refusal of a machine upgraded before its control
// plane (Upgrading to v0.1.4, step 2), whose only cause was that the new
// engine did not connect, now that the engine of the current version is
// connected (the control plane was upgraded). lem status only reads; the
// next installer run or lem update clears it (clearSettledLegacyResult).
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

// clearSettledLegacyResult drops that Result from install.json when this
// run finds the engine connected: the installer run again, or lem update,
// on a machine upgraded before its control plane.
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

// legacyNoRollback is the refusal for a rollback to a version from before
// v0.1.4.
func legacyNoRollback(kind error, v string) error {
	return refuse(kind, fmt.Sprintf("version %s is from before v0.1.4 (Lem Engine was called the agent): its units carry the old names and its engine cannot connect to a v0.1.4 control plane, so lem does not roll back to it", v),
		"install the version you want with the installer")
}
