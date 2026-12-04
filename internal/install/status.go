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
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/lem-app/lem/internal/release"
)

// Report is the installation as `lem status` shows it: read only, without
// the lock and without running anything. Every command other than
// install and update only reports an interrupted update (§6.7); enginePID is
// status.json's pid (0 if unknown), compared with current through
// /proc/<pid>/exe.
func Report(l Layout, h Host, enginePID int) []string {
	d, err := openDir(l.Lib())
	if err != nil {
		return []string{"installation: none (not installed with lem install)"}
	}
	defer d.close()
	cur, _, _ := d.readlink(currentLink)
	prev, _, _ := d.readlink(previousLink)
	lines := []string{fmt.Sprintf("installation: %s (version %s, previous %s)", l.Lib(), orNone(cur), orNone(prev))}
	b, ok, err := d.readFile(recordName, maxRecord)
	if err == nil && ok {
		r, err := parseRecord(b)
		switch {
		case errors.Is(err, ErrNewerRecord):
			lines = append(lines, "  install.json was written by a newer lem: run that one (~/.local/lib/lem/current/lem)")
		case err != nil:
			lines = append(lines, "  install.json is unreadable")
		default:
			if r.Pending != nil {
				lines = append(lines, fmt.Sprintf("  interrupted: the %s; lem update --from DIR or lem install finishes it", r.Pending.what()))
			}
			if r.Result != "" && !legacyResultSettled(l, h, r.Result, cur, enginePID) { // legacy.go: delete after v0.2
				lines = append(lines, "  "+r.Result)
			}
		}
	}
	if enginePID > 0 && release.IsVersionDir(cur) {
		want := existingReal(filepath.Join(l.Lib(), cur))
		if exe, err := h.Exe(enginePID); err == nil && !isUnder(exe, want) {
			lines = append(lines, fmt.Sprintf("  the running engine is %s, not version %s: an update stopped between the switch and the restart; lem update --from DIR or lem install runs the pending health check", exe, cur))
		}
	}
	return lines
}

// DarwinReport is what lem status adds on macOS (ADR-0008 §6.8): the two
// jobs' rows of launchctl list (read only: loaded or not, PID, last exit
// status), the lifetime line in place of linger, and the engine's log.
// Report's interrupted-update check already goes through Host.Exe
// (kern.procargs2 on macOS).
func DarwinReport(ctx context.Context, sys Systemd, l Layout) []string {
	lines := []string{"launchd (gui domain of this user):"}
	for _, u := range []string{plistEngine, plistTmux} {
		label := strings.TrimSuffix(u, ".plist")
		st, err := sys.Show(ctx, u)
		switch {
		case err != nil:
			lines = append(lines, fmt.Sprintf("  %s: unknown (%v)", label, err))
		case st.LoadState != "loaded" && plistPlaced(l, u) && !(u == plistEngine && StoppedItself(l)):
			lines = append(lines, fmt.Sprintf("  %s: not loaded: off in Login Items (System Settings > General > Login Items & Extensions)", label))
		case st.LoadState != "loaded":
			lines = append(lines, fmt.Sprintf("  %s: not loaded", label))
		case st.MainPID > 0:
			lines = append(lines, fmt.Sprintf("  %s: running, pid %d", label, st.MainPID))
		case st.ExecMainCode == 2:
			lines = append(lines, fmt.Sprintf("  %s: loaded, not running (last killed by signal %d)", label, st.ExecMainStatus))
		default:
			lines = append(lines, fmt.Sprintf("  %s: loaded, not running (last exit status %d)", label, st.ExecMainStatus))
		}
	}
	return append(lines,
		"  Lem runs while you are logged in to this Mac (macOS has no linger)",
		"  engine log: "+l.EngineLog())
}

// plistPlaced: u's plist is in ~/Library/LaunchAgents. Placed and not
// loaded is a job turned off in Login Items (ADR-0008 §6.11, F7).
func plistPlaced(l Layout, u string) bool {
	_, err := os.Lstat(filepath.Join(l.UnitDir(), u))
	return err == nil
}
