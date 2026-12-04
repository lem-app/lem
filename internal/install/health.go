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

// Health-check timing (§8.4).
const (
	healthTimeout = 60 * time.Second
	healthStable  = 20 * time.Second
	healthPoll    = time.Second
)

// reasonNotConnected is the health check's reason for an engine that runs
// and stays up but did not connect, where the version before it had.
const reasonNotConnected = "Lem Engine did not connect to the control plane, and the version before it was connected"

// exitRevoked is lem engine run's status for a machine its owner removed.
const exitRevoked = 3

// health waits until lem-engine.service is healthy on version v (§8.4):
// active, /proc/<MainPID>/exe inside V/, NRestarts and MainPID unchanged
// for 20 s, and, if needConnected (the old engine was connected), connected
// by a status.json whose pid is MainPID and whose since is not before the
// unit's start. It gives up after 60 s. An engine that exits with status 3
// (revoked) is reported as such, not as unhealthy: it is not rolled back.
func (s *session) health(v string, needConnected bool) error {
	in := s.in
	// Silence here read as a hang, and a Control-C then turned a good
	// update into a rollback (owner's checks 2026-12-01, F5).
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
			// launchd (ADR-0008 §6.7): a row without a PID and last status 3,
			// which KeepAlive keeps respawning. Status 3 alone could be a
			// crash-looping release; the engine's own record says revoked.
			return refuse(ErrRevoked, "Lem Engine exited with status 3: the owner removed this machine in the dashboard",
				"enroll it again with a fresh state directory (see lem status); this is not rolled back")
		case darwin && u.LoadState != "loaded" && in.revokedOnDisk():
			// The revoked engine booted its own job out (F9): the row is gone
			// before the loop may have seen "- 3". The job was bootstrapped
			// for this check, so only the engine removed it.
			return refuse(ErrRevoked, "Lem Engine exited with status 3: the owner removed this machine in the dashboard",
				"enroll it again with a fresh state directory (see lem status); this is not rolled back")
		case (u.ActiveState == "failed" || u.ActiveState == "inactive") && u.ExecMainCode == 1 && u.ExecMainStatus == exitRevoked:
			return refuse(ErrRevoked, "Lem Engine exited with status 3: the owner removed this machine in the dashboard",
				"enroll it again with a fresh state directory (see lem status); this is not rolled back")
		case u.ActiveState == "failed":
			// Terminal: with Restart=on-failure a crashing engine is
			// "activating (auto-restart)" between attempts, and "failed" only
			// once no restart is coming (its start limit, or an exit status
			// it is not restarted after). Waiting out the 60 s gains nothing,
			// and the rollback then starts the old version while the start
			// limit's window still counts, which is what reset-failed is for.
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
