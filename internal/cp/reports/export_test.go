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

package reports

import "time"

// HeldKeys is every key the intake's limiters hold now.
func (in *Intake) HeldKeys(now time.Time) []string {
	var out []string
	for _, w := range []interface{ Keys(time.Time) []string }{in.reporter, in.network, in.overflow, in.subject, in.all,
		in.csamNetwork, in.csamReporter, in.csamAll} {
		out = append(out, w.Keys(now)...)
	}
	return out
}

// HeldNetworks is how many networks the network limiter holds now.
func (in *Intake) HeldNetworks(now time.Time) int { return len(in.network.Keys(now)) }
