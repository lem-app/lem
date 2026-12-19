// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"io"
	"io/fs"
	"log"
	"path/filepath"

	"github.com/lem-app/lem/internal/agentplugin"
	"github.com/lem-app/lem/internal/agentsetup"
)

func agentSetup(env map[string]string) *agentsetup.Setup {
	l := layoutFrom(env)
	plugin, err := fs.Sub(agentplugin.Claude, "claude")
	if err != nil {
		panic(err) // only for a name that is not a path
	}
	dir := env["CLAUDE_CONFIG_DIR"]
	if !filepath.IsAbs(dir) {
		dir = filepath.Join(l.Home, ".claude")
	}
	return &agentsetup.Setup{Lib: l.Lib(), ConfigDir: dir, Programs: agentsetup.Programs(l.Home, env["PATH"]), Plugin: plugin}
}

// After an update the engine that starts is the new one, so this is where its plugin replaces
// the last one's, only where the user had agreed to it. Failing is no reason not to start.
func refreshAgentPlugin(logger *log.Logger, s *agentsetup.Setup) {
	done, err := s.Refresh()
	switch {
	case err != nil:
		say(logger, "agent plugin: not refreshed: %v", err)
	case done:
		say(logger, "agent plugin: refreshed")
	}
}

// Adding the plugin is the dashboard's alone: it shows the change and asks, and knows whether
// the account has the agent view. Taking it out is always the user's to do here.
func runPlugin(s *agentsetup.Setup, remove bool, stdout, stderr io.Writer) int {
	if remove {
		p, err := s.RemoveNow()
		if err != nil {
			sayTo(stderr, "lem plugin remove: %v\n", err)
			return 1
		}
		for _, c := range p.Changes {
			sayTo(stdout, "removed %s, %s from %s\n", c.Path[0], c.Path[1], p.Settings)
		}
		sayTo(stdout, "removed %s\n", p.Folder)
		return 0
	}
	st, err := s.Look()
	if err != nil {
		sayTo(stderr, "lem plugin: %v\n", err)
		return 1
	}
	text := map[agentsetup.State]string{
		agentsetup.NoClaude:     "Claude Code was not found",
		agentsetup.NotInstalled: "not installed",
		agentsetup.Installed:    "installed",
		agentsetup.Outdated:     "installed, from another version of Lem Engine",
		agentsetup.Broken:       "broken (" + st.Why + ")",
	}[st.State]
	sayTo(stdout, "Claude Code plugin: %s\n", text)
	return 0
}
