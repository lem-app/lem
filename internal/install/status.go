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
	"fmt"
	"path/filepath"

	"github.com/lem-app/lem/internal/release"
)

// Report is the installation as `lem status` shows it: read only, without
// the lock and without running anything. Every command other than
// install and update only reports an interrupted update (§6.7); agentPID is
// status.json's pid (0 if unknown), compared with current through
// /proc/<pid>/exe.
func Report(l Layout, h Host, agentPID int) []string {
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
				lines = append(lines, fmt.Sprintf("  an %s from %s to %s was interrupted; lem update --from DIR or lem install finishes it", r.Pending.Op, r.Pending.From, r.Pending.To))
			}
			if r.Result != "" {
				lines = append(lines, "  "+r.Result)
			}
		}
	}
	if agentPID > 0 && release.IsVersionDir(cur) {
		want := existingReal(filepath.Join(l.Lib(), cur))
		if exe, err := h.Exe(agentPID); err == nil && !isUnder(exe, want) {
			lines = append(lines, fmt.Sprintf("  the running agent is %s, not version %s: an update stopped between the switch and the restart; lem update --from DIR or lem install runs the pending health check", exe, cur))
		}
	}
	return lines
}
