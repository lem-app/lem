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
	"fmt"
	"path/filepath"
	"time"
)

const (
	healthTimeout = 60 * time.Second
	healthStable  = 20 * time.Second
	healthPoll    = time.Second
)

const reasonNotConnected = "Lem Engine did not connect to the control plane, and the version before it was connected"

const exitRevoked = 3

// An engine that exits 3 (revoked) is reported as such, not as unhealthy: it is not rolled back.
func (s *session) health(v string, needConnected bool) error {
	in := s.in
	// Silence here read as a hang, and a Control-C then turned a good update into a rollback.
	in.say("checking that version %s is healthy (up to %d s); do not interrupt", v, int(healthTimeout/time.Second))
	want := filepath.Join(s.lib.path, v)
	if real, err := filepath.EvalSymlinks(want); err == nil {
		want = real
	}
	deadline := in.Clock.Now().Add(healthTimeout)
	var stableSince time.Time
	lastPID, lastRestarts := -1, -1
	reason := in.Layout.engineUnit() + " did not start"
	darwin := in.Layout.darwin()
	for {
		u, err := in.Systemd.Show(s.ctx, in.Layout.engineUnit())
		now := in.Clock.Now()
		switch {
		case err != nil && darwin:
			reason = "launchctl list failed: " + err.Error()
		case err != nil:
			reason = "systemctl --user show failed: " + err.Error()
		case darwin && u.MainPID <= 0 && u.ExecMainCode == 1 && u.ExecMainStatus == exitRevoked && in.revokedOnDisk():
			// Status 3 alone could be a crash-looping release; the engine's own record says revoked.
			return refuse(ErrRevoked, "Lem Engine exited with status 3: the owner removed this machine in the dashboard",
				"enroll it again with a fresh state directory (see lem status); this is not rolled back")
		case darwin && u.LoadState != "loaded" && in.revokedOnDisk():
			// The job was bootstrapped for this check, so only the revoked engine removed it.
			return refuse(ErrRevoked, "Lem Engine exited with status 3: the owner removed this machine in the dashboard",
				"enroll it again with a fresh state directory (see lem status); this is not rolled back")
		case (u.ActiveState == "failed" || u.ActiveState == "inactive") && u.ExecMainCode == 1 && u.ExecMainStatus == exitRevoked:
			return refuse(ErrRevoked, "Lem Engine exited with status 3: the owner removed this machine in the dashboard",
				"enroll it again with a fresh state directory (see lem status); this is not rolled back")
		case u.ActiveState == "failed":
			// With Restart=on-failure, "failed" means no restart is coming; waiting out 60 s gains nothing, and the
			// rollback would start inside the start limit's window, which reset-failed clears.
			return refuse(ErrUnhealthy, fmt.Sprintf("version %s failed and is not restarting (exit code %d, status %d)", v, u.ExecMainCode, u.ExecMainStatus), "")
		case u.ActiveState != "active" || u.MainPID <= 0:
			reason = fmt.Sprintf("%s is %s", in.Layout.engineUnit(), u.ActiveState)
			stableSince, lastPID = time.Time{}, -1
		default:
			exe, err := in.Host.Exe(u.MainPID)
			if err != nil || !isUnder(exe, want) {
				reason = fmt.Sprintf("%s runs %s, not version %s", in.Layout.engineUnit(), exe, v)
				stableSince, lastPID = time.Time{}, -1
				break
			}
			if u.MainPID != lastPID || u.NRestarts != lastRestarts {
				stableSince, lastPID, lastRestarts = now, u.MainPID, u.NRestarts
			}
			if now.Sub(stableSince) < healthStable {
				reason = in.Layout.engineUnit() + " kept restarting"
				break
			}
			if needConnected && !in.connected(u) {
				reason = reasonNotConnected
				break
			}
			return nil
		}
		if !now.Before(deadline) {
			return refuse(ErrUnhealthy, fmt.Sprintf("version %s is not healthy after %s: %s", v, healthTimeout, reason), "")
		}
		if err := in.Clock.Sleep(s.ctx, healthPoll); err != nil {
			return err
		}
	}
}
