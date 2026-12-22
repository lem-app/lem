// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

import (
	"encoding/json"
	"errors"
	"os"
)

// Read only and lenient: a file in a newer format is peeked at, never rewritten.

var stateKinds = []struct {
	kind, file string
	// Not written by every enrolled engine: it counts only once it is there.
	optional bool
}{
	{"enrollment", "enrollment.json", false},
	{"state", "state.json", false},
	// An engine that does not read it would admit anybody to a machine with Lock on.
	{"lock", lockFile, true},
}

// The engine keeps this from its first lock on, and admits nobody once the lock's own file is gone
// from beside it. An engine that knows neither would admit anybody.
const lockFile, lockMarker = "lock.json", "lock.exists"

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
	if !ok && err == nil && file == lockFile {
		ok, err = in.hasState(lockMarker)
		one := 1
		p.Schema = &one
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

func (in *Installer) hasState(name string) (bool, error) {
	d, err := openDir(in.Layout.StateDir())
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer d.close()
	_, ok, err := d.readFile(name, 4<<10)
	return ok, err
}

const revokedFile = "revoked"

func (in *Installer) revokedOnDisk() bool {
	ok, err := in.hasState(revokedFile)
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
