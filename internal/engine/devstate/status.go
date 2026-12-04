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

package devstate

import (
	"encoding/json"
	"fmt"
)

// StatusFile is written by `lem engine run` on every control-channel state
// change and read by `lem status`. It is a report, not state: nothing
// reads it back to decide anything.
const StatusFile = "status.json"

// Control-channel states in Status.Control.
const (
	ControlConnecting   = "connecting"
	ControlConnected    = "connected"
	ControlDisconnected = "disconnected"
	ControlRevoked      = "revoked" // 4010: the engine stopped retrying
	ControlStopped      = "stopped" // the engine exited
)

// Status is status.json.
type Status struct {
	PID         int    `json:"pid"`
	Control     string `json:"control"`
	Since       int64  `json:"since"` // Unix ms, wall clock, display only
	LastError   string `json:"last_error,omitempty"`
	Connections int    `json:"connections"`
}

// SaveStatus writes status.json.
func (d *Dir) SaveStatus(s Status) error {
	b, err := json.Marshal(s)
	if err != nil {
		return fmt.Errorf("devstate: %w", err)
	}
	return d.WriteFile(StatusFile, b)
}

// LoadStatus reads status.json; ErrNotExist when the engine never ran. It
// is lenient (ADR-0005 §8.3): status.json has no schema and is a report,
// so members another engine version writes are ignored, not refused.
func (d *Dir) LoadStatus() (*Status, error) {
	b, err := d.ReadFile(StatusFile, 16<<10)
	if err != nil {
		return nil, err
	}
	var s Status
	if err := json.Unmarshal(b, &s); err != nil {
		return nil, fmt.Errorf("devstate: %s: %w", StatusFile, err)
	}
	return &s, nil
}
