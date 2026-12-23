// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/agentsetup"
	"github.com/lem-app/lem/internal/install"
)

func agentsHere(env map[string]string) agentsetup.Agents {
	l := layoutFrom(env)
	return agentsetup.Of(l.Lib(), l.Home, env)
}

// startAgentPlugins brings the agents' plugins up to date beside the engine, which neither waits for
// that nor fails with it. The end of the engine waits a moment for a change under way, not for the
// reading before it: one cut short would pass for a plugin the user took out by hand.
func startAgentPlugins(logger *log.Logger, agents agentsetup.Agents) (settle func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer func() {
			if r := recover(); r != nil {
				say(logger, "agent plugins: %v", r)
			}
		}()
		updateAgentPlugins(logger, agents)
	}()
	return func() {
		select {
		case <-done:
		case <-time.After(time.Second):
		}
	}
}

// After an update the engine that starts is the new one, so this is where its plugins replace
// the last one's, and where an agent without one gets it unless the user said no.
func updateAgentPlugins(logger *log.Logger, agents agentsetup.Agents) {
	for _, a := range agents.All() {
		done, err := a.Refresh()
		switch {
		case err != nil:
			say(logger, "agent plugin: %s: not refreshed: %v", a.ID(), err)
		case done:
			say(logger, "agent plugin: %s: refreshed", a.ID())
		}
		if !a.Here() {
			continue
		}
		p, err := a.AddNow()
		switch {
		case err != nil:
			say(logger, "agent plugin: %s: not added: %v", a.ID(), err)
		case p != nil:
			say(logger, "agent plugin: %s: added", a.ID())
		}
	}
}

// pluginLine is a line of lem plugin's and of lem status's.
func pluginLine(a agentsetup.Agent, st agentsetup.Status) string {
	text := map[agentsetup.State]string{
		agentsetup.NoClaude:     a.Name() + " was not found",
		agentsetup.NoAgent:      a.Name() + " was not found",
		agentsetup.NotInstalled: "not installed",
		agentsetup.Installed:    "installed",
		agentsetup.Outdated:     "installed, outdated",
		agentsetup.Broken:       "broken, run lem plugin add " + a.ID(),
	}[st.State]
	switch st.Why {
	case agentsetup.WhyOff:
		text = "switched off in " + a.Name()
	case agentsetup.WhyOld:
		text = "installed"
	}
	if st.Note != "" {
		text += ", " + st.Note
	}
	return a.Name() + " plugin: " + text
}

func addPlugin(a agentsetup.Agent, stdout io.Writer) error {
	st, err := a.Look()
	if err != nil {
		return err
	}
	if st.State == agentsetup.Installed {
		sayTo(stdout, "Lem's plugin is already in %s\n", a.Name())
		return nil
	}
	p, err := a.Plan(agentsetup.Install)
	if err == nil {
		err = a.Apply(agentsetup.Install, p.Digest)
	}
	if err != nil {
		return err
	}
	for _, line := range install.PluginAdded(a, p) {
		sayTo(stdout, "%s\n", line)
	}
	return nil
}

type removal struct {
	agent agentsetup.Agent
	plan  *agentsetup.Plan
}

// removals is what there is to take out of agents. One that cannot be taken out stops no other: its
// error comes with what can. Nothing at all is an error as well.
func removals(agents []agentsetup.Agent) ([]removal, error) {
	var out []removal
	var failed []error
	for _, a := range agents {
		p, err := a.Plan(agentsetup.Remove)
		switch {
		case err == nil:
			out = append(out, removal{a, p})
		case agentsetup.CodeOf(err) != agentsetup.CodeNotInstalled && (len(agents) == 1 || a.Place() != ""):
			failed = append(failed, fmt.Errorf("%s: %w", a.Name(), err))
		}
	}
	if len(out) == 0 && len(failed) == 0 {
		return nil, errors.New("it is not installed")
	}
	return out, errors.Join(failed...)
}

func (r removal) show(stdout io.Writer) {
	p := r.plan
	if len(p.Changes) > 0 {
		sayTo(stdout, "This takes out of %s:\n", p.Settings)
	}
	for _, c := range p.Changes {
		sayTo(stdout, "  %s: {%q: %s}\n", c.Path[0], c.Path[1], c.Old)
	}
	if p.Deletes {
		sayTo(stdout, "and the file itself, which Lem made and holds nothing else.\n")
	}
	if p.Link != "" {
		sayTo(stdout, "This takes the plugin out of %s: it deletes the link %s.\n", r.agent.Name(), p.Link)
	}
	sayTo(stdout, "It deletes %s.\n", p.Folder)
}

// What is taken out is what was shown: what changed while the question stood is left.
func removePlugins(newDeps depsFunc, agents []agentsetup.Agent, yes bool, stdin io.Reader, stdout io.Writer) error {
	all, failed := removals(agents)
	if len(all) == 0 {
		return failed
	}
	for _, r := range all {
		r.show(stdout)
	}
	if !yes {
		d, err := newDeps(stdin, stdout, "plugin")
		if err != nil {
			return err
		}
		question := "Remove the plugin?"
		if len(all) > 1 {
			question = "Remove the plugins?"
		}
		ok, err := d.prompt.Confirm(question)
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("not removed; without a terminal: lem plugin remove --yes")
		}
	}
	for _, r := range all {
		if err := r.agent.Apply(agentsetup.Remove, r.plan.Digest); err != nil {
			failed = errors.Join(failed, fmt.Errorf("%s: %w", r.agent.Name(), err))
			continue
		}
		sayTo(stdout, "removed from %s\n", r.agent.Name())
	}
	return failed
}

func listPlugins(agents agentsetup.Agents, stdout io.Writer) error {
	for _, a := range agents.All() {
		st, err := a.Look()
		if err != nil {
			return err
		}
		sayTo(stdout, "%s\n", pluginLine(a, st))
	}
	return nil
}

// Installing Lem adds the plugin to each agent there is (lem install --no-plugin leaves them
// out), and the dashboard asks. Without the agent view on the account a plugin links to nothing.
func runPlugin(newDeps depsFunc, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	do := ""
	if len(args) > 0 {
		do, args = args[0], args[1:]
	}
	takes, known := map[string]struct{ least, most int }{"": {0, 0}, "add": {1, 1}, "remove": {0, 1}}[do]
	fs := flag.NewFlagSet("plugin "+do, flag.ContinueOnError)
	fs.SetOutput(stderr)
	yes := false
	if do == "remove" {
		fs.BoolVar(&yes, "yes", false, "confirm without a prompt")
	}
	// The agent may stand before the flags as well as after them.
	var named []string
	for known {
		if fs.Parse(args) != nil {
			return 2
		}
		if fs.NArg() == 0 {
			break
		}
		named, args = append(named, fs.Arg(0)), fs.Args()[1:]
	}
	if !known || len(named) < takes.least || len(named) > takes.most {
		sayTo(stderr, "%s", usage)
		return 2
	}
	agents := agentsHere(environment())
	which := agents.All()
	if len(named) == 1 {
		a := agents.Find(named[0])
		if a == nil {
			var ids []string
			for _, a := range which {
				ids = append(ids, a.ID())
			}
			sayTo(stderr, "lem plugin %s: Lem has no plugin for %q; it has one for %s\n", do, named[0], strings.Join(ids, " and "))
			return 2
		}
		which = []agentsetup.Agent{a}
	}
	var err error
	switch do {
	case "":
		err = listPlugins(agents, stdout)
	case "add":
		err = addPlugin(which[0], stdout)
	case "remove":
		err = removePlugins(newDeps, which, yes, stdin, stdout)
	}
	if err != nil {
		sayTo(stderr, "%s: %v\n", strings.TrimSpace("lem plugin "+do), err)
		return 1
	}
	return 0
}
