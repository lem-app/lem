// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

import (
	"fmt"

	"github.com/lem-app/lem/internal/agentsetup"
)

// addAgentPlugins adds Lem's plugin to each coding agent on this machine: installing Lem is the
// yes, so it is not asked, and what was changed is said. Where an agent is not, or the user took
// said no, nothing is said. A failure is said and is no failure of the install, which goes
// on, as do the other agents.
func (in *Installer) addAgentPlugins() {
	for _, a := range in.Agents.All() {
		p, err := a.AddNow()
		switch {
		case err != nil:
			in.say("note: Lem's plugin was not added to %s: %v.%s", a.Name(), err, addLater(a, err))
		case p != nil:
			for _, line := range PluginAdded(a, p) {
				in.say("%s", line)
			}
		}
	}
}

// addLater is what to do about a refusal of Claude Code's; another agent's says it itself.
func addLater(a agentsetup.Agent, err error) string {
	if a.ID() != agentsetup.ClaudeCode {
		return ""
	}
	if agentsetup.CodeOf(err) == agentsetup.CodeConflict {
		// The dashboard would refuse it too: only the user can settle which lem is meant.
		return " Removing that \"lem\" marketplace from " + a.(*agentsetup.Setup).SettingsFile() + " lets a later lem install add it."
	}
	return " To add it later, choose Agent view in a terminal's menu in the dashboard."
}

// PluginAdded says what adding the plugin to a changed, and how to undo it.
func PluginAdded(a agentsetup.Agent, p *agentsetup.Plan) []string {
	out := "to take it out: lem plugin remove " + a.ID()
	if p.Link != "" {
		return []string{fmt.Sprintf("added Lem's plugin to %s: %s links to %s", a.Name(), p.Link, p.Folder), out}
	}
	where := p.Settings
	switch {
	case p.Target != "":
		where += " (a link to " + p.Target + ")"
	case p.Creates:
		where += ", a new file"
	}
	lines := []string{fmt.Sprintf("added Lem's plugin to %s; in %s:", a.Name(), where)}
	for _, c := range p.Changes {
		lines = append(lines, fmt.Sprintf("  %s: {%q: %s}", c.Path[0], c.Path[1], c.New))
	}
	return append(lines, out)
}

func (in *Installer) placedAgents() agentsetup.Agents {
	return agentsetup.Of(in.Layout.Lib(), in.Layout.Home, in.Env)
}

func whereIn(a agentsetup.Agent, at string) string {
	if a.ID() == agentsetup.ClaudeCode {
		return "Claude Code's settings, " + at
	}
	return a.Name() + ", " + at
}

// What makes each agent load the plugin goes first, as it names files that go. What cannot be
// changed safely is left as it is, which is said, and the rest of the uninstall goes on.
func (in *Installer) removeAgentPlugins() {
	for _, a := range in.placedAgents().All() {
		at := a.Place()
		p, err := a.RemoveNow()
		switch {
		case err == nil && (len(p.Changes) > 0 || p.Link != ""):
			in.say("removed Lem's plugin from %s (%s)", a.Name(), at)
		case err != nil && at != "":
			if cerr := a.RemoveFiles(); cerr != nil {
				in.say("note: %v", cerr)
			}
			byHand := "Remove the link " + at + " if it is there."
			if a.ID() == agentsetup.ClaudeCode {
				byHand = "In Claude's settings.json, remove \"lem\" under \"extraKnownMarketplaces\" and \"lem-agent@lem\" under \"enabledPlugins\"."
			}
			in.say("note: Lem's plugin was not taken out of %s: %v. %s", a.Name(), err, byHand)
		case err != nil:
			// Not installed: what may be left is the record that the user took it out.
			_ = a.RemoveFiles()
		}
	}
	if err := agentsetup.ForgetDecline(in.Layout.Lib()); err != nil {
		in.say("note: %v", err)
	}
}
