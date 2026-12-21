// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"errors"
	"flag"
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
	return &agentsetup.Setup{Lib: l.Lib(), Home: l.Home, ConfigDir: dir, Programs: agentsetup.Programs(l.Home, env["PATH"]), Plugin: plugin}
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

// What is taken out is what was shown: settings that changed while the question stood are left.
func removePlugin(newDeps depsFunc, s *agentsetup.Setup, yes bool, stdin io.Reader, stdout io.Writer) error {
	p, err := s.Plan(agentsetup.Remove)
	if err != nil {
		return err
	}
	if len(p.Changes) > 0 {
		sayTo(stdout, "This takes out of %s:\n", p.Settings)
	}
	for _, c := range p.Changes {
		sayTo(stdout, "  %s: {%q: %s}\n", c.Path[0], c.Path[1], c.Old)
	}
	if p.Deletes {
		sayTo(stdout, "and the file itself, which Lem made and holds nothing else.\n")
	}
	sayTo(stdout, "It deletes %s.\n", p.Folder)
	if !yes {
		d, err := newDeps(stdin, stdout, "plugin")
		if err != nil {
			return err
		}
		ok, err := d.prompt.Confirm("Remove the plugin?")
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("not removed; without a terminal: lem plugin remove --yes")
		}
	}
	if err := s.Apply(agentsetup.Remove, p.Digest); err != nil {
		return err
	}
	sayTo(stdout, "removed\n")
	return nil
}

// Adding the plugin is the installer's, where Claude Code is (lem install --no-plugin leaves it
// out), and the dashboard's, which shows the change and asks. Without the agent view on the
// account the plugin links to nothing. Taking it out is always the user's to do here.
func runPlugin(newDeps depsFunc, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	s := agentSetup(environment())
	if len(args) > 0 && args[0] == "remove" {
		fs := flag.NewFlagSet("plugin remove", flag.ContinueOnError)
		fs.SetOutput(stderr)
		yes := fs.Bool("yes", false, "confirm without a prompt")
		if fs.Parse(args[1:]) != nil {
			return 2
		}
		if fs.NArg() == 0 {
			if err := removePlugin(newDeps, s, *yes, stdin, stdout); err != nil {
				sayTo(stderr, "lem plugin remove: %v\n", err)
				return 1
			}
			return 0
		}
		args = fs.Args()
	}
	if len(args) > 0 {
		sayTo(stderr, "%s", usage)
		return 2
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
