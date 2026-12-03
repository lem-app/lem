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
	"encoding/json"
	"errors"
	"os"
)

// The engine's state directory, read only (§6.5: the installer never writes
// there). Every read is lenient: a file the engine wrote in a newer format
// is peeked at, not decoded strictly, and never rewritten.

// The persisted files under the format rule this binary knows (§8.3), and
// where they are. install.json is the record itself.
var stateKinds = []struct{ kind, file string }{
	{"enrollment", "enrollment.json"},
	{"state", "state.json"},
}

// recordKind is install.json's kind. The floor applies to it and to
// stateKinds; any other kind names a file this binary never touches.
const recordKind = "install"

type engineStatus struct {
	PID     int    `json:"pid"`
	Control string `json:"control"`
	Since   int64  `json:"since"` // Unix ms, wall clock
}

func (in *Installer) readState(name string, v any) (bool, error) {
	return in.readStateMax(name, 1<<20, v)
}

// maxPersisted bounds a persisted file read for its schema (state.json
// grows with the resource rows).
const maxPersisted = 64 << 20

func (in *Installer) readStateMax(name string, max int64, v any) (bool, error) {
	d, err := openDir(in.Layout.StateDir())
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer d.close()
	b, ok, err := d.readFile(name, max)
	if err != nil || !ok {
		return false, err
	}
	return true, json.Unmarshal(b, v)
}

// enrolledTo is enrollment.json's cp_origin, "" if not enrolled.
func (in *Installer) enrolledTo() (string, error) {
	var e struct {
		CPOrigin string `json:"cp_origin"`
	}
	ok, err := in.readState("enrollment.json", &e)
	if err != nil || !ok {
		return "", err
	}
	return e.CPOrigin, nil
}

// diskSchema is the schema of a persisted file on disk; present is false
// if the file does not exist.
// diskSchema is the schema of a persisted file on disk; present is false
// if the file does not exist. A file that exists but cannot be read, does
// not parse or has no integer schema is an error: the floor then refuses
// (it fails closed, S-5).
func (in *Installer) diskSchema(file string) (n int, present bool, err error) {
	var p struct {
		Schema *int `json:"schema"`
	}
	ok, err := in.readStateMax(file, maxPersisted, &p)
	if ok && err == nil && p.Schema == nil {
		err = errors.New("no schema member")
	}
	if !ok || err != nil {
		return 0, ok, err
	}
	return *p.Schema, true, nil
}

// status reads status.json. Unknown members are ignored (§8.3: lenient).
func (in *Installer) status() (engineStatus, bool) {
	var st engineStatus
	ok, err := in.readState("status.json", &st)
	return st, ok && err == nil
}

// revokedFile is the engine's durable record that its owner removed the
// machine (devstate.RevokedFile): it writes it before exiting with status 3.
const revokedFile = "revoked"

// revokedOnDisk reports that record, read as a regular file.
func (in *Installer) revokedOnDisk() bool {
	d, err := openDir(in.Layout.StateDir())
	if err != nil {
		return false
	}
	defer d.close()
	_, ok, err := d.readFile(revokedFile, 4<<10)
	return ok && err == nil
}

// connected reports whether status.json says the engine running as this
// unit's MainPID is connected. The pid decides: a killed engine's stale
// "connected" names its own pid, never the new MainPID (§8.4). status.json's
// since is not compared with the unit's start: both are wall-clock times,
// and a clock step (a board without an RTC syncing NTP after boot) would
// make a genuine connected look stale and roll back a healthy update.
func (in *Installer) connected(u UnitStatus) bool {
	if u.ActiveState != "active" || u.MainPID <= 0 {
		return false
	}
	st, ok := in.status()
	return ok && st.PID == u.MainPID && st.Control == "connected"
}
