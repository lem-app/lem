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
	"time"
)

// The agent's state directory, read only (§6.5: the installer never writes
// there). Every read is lenient: a file the agent wrote in a newer format
// is peeked at, not decoded strictly, and never rewritten.

// The persisted files under the format rule this binary knows (§8.3), and
// where they are. install.json is the record itself.
var stateKinds = []struct{ kind, file string }{
	{"enrollment", "enrollment.json"},
	{"state", "state.json"},
}

const recordKind = "install"

// knownKinds are the format kinds this binary applies the floor and the
// format-change consent to; any other kind names a file it never touches.
var knownKinds = []string{"enrollment", "state", recordKind}

type agentStatus struct {
	PID     int    `json:"pid"`
	Control string `json:"control"`
	Since   int64  `json:"since"` // Unix ms, wall clock
}

func (in *Installer) readState(name string, v any) (bool, error) {
	d, err := openDir(in.Layout.StateDir())
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer d.close()
	b, ok, err := d.readFile(name, 1<<20)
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
func (in *Installer) diskSchema(file string) (n int, present bool, err error) {
	var p struct {
		Schema int `json:"schema"`
	}
	ok, err := in.readState(file, &p)
	return p.Schema, ok, err
}

// status reads status.json. Unknown members are ignored (§8.3: lenient).
func (in *Installer) status() (agentStatus, bool) {
	var st agentStatus
	ok, err := in.readState("status.json", &st)
	return st, ok && err == nil
}

// statusSlack allows for a wall-clock step between the unit's start and
// the agent's write; the pid match is the real check (§8.4, §8.6).
const statusSlack = 5 * time.Second

// connected reports whether status.json says the agent running as this
// unit's MainPID is connected: the pid must equal MainPID and since must
// not be earlier than the unit's start. A killed agent's stale
// "connected" therefore never counts (§8.4).
func (in *Installer) connected(u UnitStatus) bool {
	if u.ActiveState != "active" || u.MainPID <= 0 {
		return false
	}
	st, ok := in.status()
	if !ok || st.PID != u.MainPID || st.Control != "connected" {
		return false
	}
	return !time.UnixMilli(st.Since).Before(u.ExecMainStart.Add(-statusSlack))
}
