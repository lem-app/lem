// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package devstate

import (
	"encoding/json"
	"fmt"
)

// A report, not state: nothing reads it back to decide anything.
const StatusFile = "status.json"

const (
	ControlConnecting   = "connecting"
	ControlConnected    = "connected"
	ControlDisconnected = "disconnected"
	ControlRevoked      = "revoked"
	ControlStopped      = "stopped"
)

type Status struct {
	PID         int    `json:"pid"`
	Control     string `json:"control"`
	Since       int64  `json:"since"` // Unix ms, wall clock, display only
	LastError   string `json:"last_error,omitempty"`
	Connections int    `json:"connections"`
}

func (d *Dir) SaveStatus(s Status) error {
	b, err := json.Marshal(s)
	if err != nil {
		return fmt.Errorf("devstate: %w", err)
	}
	return d.WriteFile(StatusFile, b)
}

// Lenient: members another engine version writes are ignored, not refused.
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
