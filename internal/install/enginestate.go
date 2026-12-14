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

// Read only and lenient: a file in a newer format is peeked at, never rewritten.

var stateKinds = []struct{ kind, file string }{
	{"enrollment", "enrollment.json"},
	{"state", "state.json"},
}

const recordKind = "install"

type engineStatus struct {
	PID     int    `json:"pid"`
	Control string `json:"control"`
	Since   int64  `json:"since"` // Unix ms, wall clock
}

func (in *Installer) readState(name string, v any) (bool, error) {
	return in.readStateMax(name, 1<<20, v)
}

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

// A file that exists but cannot be read or parsed is an error: the floor fails closed.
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

func (in *Installer) status() (engineStatus, bool) {
	var st engineStatus
	ok, err := in.readState("status.json", &st)
	return st, ok && err == nil
}

const revokedFile = "revoked"

func (in *Installer) revokedOnDisk() bool {
	d, err := openDir(in.Layout.StateDir())
	if err != nil {
		return false
	}
	defer d.close()
	_, ok, err := d.readFile(revokedFile, 4<<10)
	return ok && err == nil
}

// The pid decides. since is not compared with the unit's start: a clock step (an RTC-less
// board syncing NTP) would make a genuine connected look stale and roll back a healthy update.
func (in *Installer) connected(u UnitStatus) bool {
	if u.ActiveState != "active" || u.MainPID <= 0 {
		return false
	}
	st, ok := in.status()
	return ok && st.PID == u.MainPID && st.Control == "connected"
}
