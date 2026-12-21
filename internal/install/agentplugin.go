// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

import (
	"path/filepath"

	"github.com/lem-app/lem/internal/agentsetup"
)

// addAgentPlugin adds Lem's plugin to Claude Code where it is on this machine: installing Lem
// is the yes, so it is not asked, and what was changed is said. Where Claude Code is not, or
// the user took the plugin out, nothing is said. A failure is said and is no failure of the
// install, which goes on.
func (in *Installer) addAgentPlugin() {
	if in.Plugin == nil {
		return
	}
	p, err := in.Plugin.AddNow()
	switch {
	case agentsetup.CodeOf(err) == agentsetup.CodeConflict:
		// The dashboard would refuse it too: only the user can settle which lem is meant.
		in.say("note: Lem's plugin was not added to Claude Code: %v. Removing that \"lem\" marketplace from %s lets a later lem install add it.",
			err, filepath.Join(in.Plugin.ConfigDir, "settings.json"))
		return
	case err != nil:
		in.say("note: Lem's plugin was not added to Claude Code: %v. To add it later, choose Agent view in a terminal's menu in the dashboard.", err)
		return
	}
	if p == nil {
		return
	}
	where := p.Settings
	switch {
	case p.Target != "":
		where += " (a link to " + p.Target + ")"
	case p.Creates:
		where += ", a new file"
	}
	in.say("added Lem's plugin to Claude Code; in %s:", where)
	for _, c := range p.Changes {
		in.say("  %s: {%q: %s}", c.Path[0], c.Path[1], c.New)
	}
	in.say("to take it out: lem plugin remove")
}
