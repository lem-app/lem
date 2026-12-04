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
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

// EngineLabel is the engine's launchd label (ADR-0008 §6.2); its plist is
// EngineLabel + ".plist" in UnitDir. launchd gives a job its label in
// XPC_SERVICE_NAME.
const EngineLabel = "gg.lem.engine"

// stoppedName is the "Lem stopped itself" marker in Lib (owner's checks
// 2026-12-01, F9). On macOS a revoked engine boots its own job out, which
// leaves the plist placed and the job not loaded: the same state as the
// user turning Lem off in Login Items (F7). The marker tells the two apart.
// It lives in Lib, not the state directory, because re-enrolment moves
// the state directory aside; uninstall removes it with Lib.
const stoppedName = "engine-stopped-itself"

// StoppedItselfFile is the marker's path.
func (l Layout) StoppedItselfFile() string { return filepath.Join(l.Lib(), stoppedName) }

// StoppedItself reports that the engine's job is not loaded because the
// engine booted it out itself (revoked), not because the user turned Lem
// off: a regular file at StoppedItselfFile. Starting the job is then
// right; without the marker, a placed plist whose job is not loaded is the
// user's choice.
func StoppedItself(l Layout) bool {
	fi, err := os.Lstat(l.StoppedItselfFile())
	return err == nil && fi.Mode().IsRegular()
}

// MarkStoppedItself records that the engine is about to boot its own job
// out. Lib must exist (an installed Lem); the file is never written
// through a symlink.
func MarkStoppedItself(l Layout) error {
	f, err := os.OpenFile(l.StoppedItselfFile(), os.O_WRONLY|os.O_CREATE|os.O_TRUNC|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	_, err = f.WriteString("Lem Engine booted its own job out: this machine was removed by its owner\n")
	return errors.Join(err, f.Close())
}

// ClearStoppedItself removes the marker, if any, before something starts
// the engine's job again (lem enroll, install, update, rollback). A
// revoked engine writes it again.
func ClearStoppedItself(l Layout) error {
	if err := os.Remove(l.StoppedItselfFile()); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// engineStarting runs before the installer starts the engine's job (install,
// update, rollback): the marker goes first, so a revoked engine that boots
// itself out again writes a fresh one.
func (s *session) engineStarting() {
	if s.in.Layout.darwin() {
		if err := ClearStoppedItself(s.in.Layout); err != nil {
			s.in.say("note: %v", err)
		}
	}
}
