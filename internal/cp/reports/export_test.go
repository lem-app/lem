// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
