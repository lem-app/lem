// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/lem-app/lem/internal/agentsetup"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

func setupEnv(t *testing.T) (e *env, id, settings string) {
	t.Helper()
	e, id, home := fileEnv(t)
	settings = filepath.Join(home, ".claude", "settings.json")
	lib := filepath.Join(home, "lib")
	for _, d := range []string{filepath.Dir(settings), lib} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	write(t, settings, "{}")
	e.m.cfg.AgentSetup = agentsetup.Of(lib, home, nil)
	e.m.cfg.AgentSetup.Claude.Plugin = fstest.MapFS{"lem-agent/hooks/register.js": {Data: []byte("//")}}
	e.m.cfg.AgentView = func() bool { return true }
	return e, id, settings
}

func (e *env) setup(l lease, id, do, digest string) (AgentSetupAnswer, error) {
	e.t.Helper()
	return e.setupOf(l, id, agentsetup.ClaudeCode, do, digest)
}

func (e *env) setupOf(l lease, id, agent, do, digest string) (a AgentSetupAnswer, err error) {
	e.t.Helper()
	b, err := e.m.agentSetup(l, trm(id), agent, do, digest)
	if err == nil {
		if jerr := json.Unmarshal(b, &a); jerr != nil {
			e.t.Fatal(jerr)
		}
	}
	return a, err
}

func TestAgentSetupAsksThenInstalls(t *testing.T) {
	parallel(t)
	e, id, settings := setupEnv(t)
	owner := e.lease(trm(id), protocol.ActTerminalAttach)
	ask := func(do, digest string) AgentSetupAnswer {
		t.Helper()
		a, err := e.setup(owner, id, do, digest)
		if err != nil {
			t.Fatalf("%s: %v", do, err)
		}
		return a
	}
	if a := ask(SetupState, ""); a.State != agentsetup.NotInstalled || a.Plan != nil {
		t.Fatalf("%+v", a)
	}
	plan := ask(SetupPlanInstall, "").Plan
	if plan == nil || plan.Digest == "" || read(t, settings) != "{}" {
		t.Fatalf("the plan is %+v, and the settings %q", plan, read(t, settings))
	}
	if a := ask(SetupInstall, strings.Repeat("0", 64)); a.Error != agentsetup.CodeChanged || a.State != agentsetup.NotInstalled || read(t, settings) != "{}" {
		t.Fatalf("a yes to something else: %+v", a)
	}
	if a := ask(SetupInstall, plan.Digest); a.Error != "" || a.State != agentsetup.Installed {
		t.Fatalf("%+v", a)
	}
	// Taken out by hand, so that everything is as it was when that yes was given: it is spent.
	lib := e.m.cfg.AgentSetup.Claude.Lib
	if err := os.RemoveAll(filepath.Join(lib, "agent")); err != nil {
		t.Fatal(err)
	}
	write(t, settings, "{}")
	if a := ask(SetupInstall, plan.Digest); a.Error != agentsetup.CodeChanged || read(t, settings) != "{}" {
		t.Fatalf("the same yes a second time: %+v", a)
	}
	if a := ask(SetupInstall, ask(SetupPlanInstall, "").Plan.Digest); a.Error != "" || a.State != agentsetup.Installed {
		t.Fatalf("a new yes: %+v", a)
	}
	if a := ask(SetupRemove, ask(SetupPlanRemove, "").Plan.Digest); a.Error != "" || a.State != agentsetup.NotInstalled || read(t, settings) != "{}" {
		t.Fatalf("%+v %q", a, read(t, settings))
	}
	// A yes is good where it was shown, for the last thing shown.
	again := ask(SetupPlanInstall, "").Plan.Digest
	if a, err := e.setup(e.lease(trm(id), protocol.ActTerminalAttach), id, SetupInstall, again); err != nil || a.Error != agentsetup.CodeChanged || read(t, settings) != "{}" {
		t.Fatalf("shown on another connection: %+v, %v", a, err)
	}
	if a := ask(SetupPlanRemove, ""); a.Error != agentsetup.CodeNotInstalled {
		t.Fatalf("%+v", a)
	}
	if a := ask(SetupInstall, again); a.Error != agentsetup.CodeChanged || read(t, settings) != "{}" {
		t.Fatalf("asked about something else since: %+v", a)
	}
	for _, c := range [][2]string{{SetupInstall, ""}, {SetupRemove, ""}, {SetupState, plan.Digest}, {"else", ""}} {
		if _, err := e.setup(owner, id, c[0], c[1]); resource.CodeOf(err) != resource.ErrInvalidArgument {
			t.Fatalf("%v: %v", c, err)
		}
	}
}

// openCode puts the program where its own installer does.
func openCode(t *testing.T, home string) {
	t.Helper()
	bin := filepath.Join(home, ".opencode/bin/opencode")
	if err := os.MkdirAll(filepath.Dir(bin), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
}

// Each agent is asked about by its name, and a yes to one is none to another. The state without a
// name is Claude Code's, as before there were others, with those found.
func TestAgentSetupOfSeveral(t *testing.T) {
	parallel(t)
	e, id, settings := setupEnv(t)
	home := filepath.Dir(filepath.Dir(settings))
	owner := e.lease(trm(id), protocol.ActTerminalAttach)
	ask := func(agent, do, digest string) AgentSetupAnswer {
		t.Helper()
		a, err := e.setupOf(owner, id, agent, do, digest)
		if err != nil {
			t.Fatalf("%s %s: %v", agent, do, err)
		}
		return a
	}
	states := func(want ...string) {
		t.Helper()
		var got []string
		for _, a := range ask(agentsetup.ClaudeCode, SetupState, "").Agents {
			got = append(got, a.Agent+" "+string(a.State))
		}
		if !slices.Equal(got, want) {
			t.Fatalf("the agents are %q, want %q", got, want)
		}
	}
	states("claude-code not_installed")
	if a := ask(agentsetup.OpenCode, SetupPlanInstall, ""); a.State != agentsetup.NoAgent || a.Error != agentsetup.CodeNoAgent {
		t.Fatalf("%+v", a)
	}
	openCode(t, home)
	states("claude-code not_installed", "opencode not_installed")
	plan := ask(agentsetup.OpenCode, SetupPlanInstall, "").Plan
	link := filepath.Join(home, ".config/opencode/plugins/lem-agent")
	if plan == nil || plan.Link != link || plan.Settings != "" || plan.Changes != nil {
		t.Fatalf("%+v", plan)
	}
	if a := ask(agentsetup.ClaudeCode, SetupInstall, plan.Digest); a.Error != agentsetup.CodeChanged || read(t, settings) != "{}" {
		t.Fatalf("a yes to another agent's: %+v", a)
	}
	if a := ask(agentsetup.OpenCode, SetupInstall, plan.Digest); a.Error != agentsetup.CodeChanged {
		t.Fatalf("that yes a second time: %+v", a)
	}
	plan = ask(agentsetup.OpenCode, SetupPlanInstall, "").Plan
	if a := ask(agentsetup.OpenCode, SetupInstall, plan.Digest); a.Error != "" || a.State != agentsetup.Installed || a.Agents != nil {
		t.Fatalf("%+v", a)
	}
	states("claude-code not_installed", "opencode installed")
	if a := ask(agentsetup.OpenCode, SetupRemove, ask(agentsetup.OpenCode, SetupPlanRemove, "").Plan.Digest); a.Error != "" || a.State != agentsetup.NotInstalled {
		t.Fatalf("%+v", a)
	}
	if _, err := os.Lstat(link); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the link is still there: %v", err)
	}
	if _, err := e.setupOf(owner, id, "pi", SetupState, ""); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Fatalf("an agent Lem has no plugin for: %v", err)
	}
}

// A page is told of the agents it can start with an Agent view: those with the plugin, and no other.
func TestSessionsTellTheAgentsSetUp(t *testing.T) {
	parallel(t)
	e, id, settings := setupEnv(t)
	home := filepath.Dir(filepath.Dir(settings))
	openCode(t, home)
	agents := e.m.cfg.AgentSetup
	p, err := e.m.openSessions(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	told := func(what string, want ...string) {
		t.Helper()
		p.until(t, what, func(l sessionList) bool { return slices.Equal(l.Agents, want) })
	}
	do := func(agent string, of agentsetup.Action) {
		t.Helper()
		a := agents.Find(agent)
		plan, err := a.Plan(of)
		if err == nil {
			err = a.Apply(of, plan.Digest)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	program := func(name, text string) {
		t.Helper()
		at := filepath.Join(home, name)
		if err := os.MkdirAll(filepath.Dir(at), 0o700); err != nil {
			t.Fatal(err)
		}
		_ = os.Remove(at)
		if err := os.WriteFile(at, []byte(text), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	const claude, opencode = ".local/bin/claude", ".opencode/bin/opencode"
	program(claude, "#!/bin/sh\n")
	told("found, with no plugin")
	do(agentsetup.OpenCode, agentsetup.Install)
	told("one with its plugin", agentsetup.OpenCode)
	do(agentsetup.ClaudeCode, agentsetup.Install)
	told("both", agentsetup.ClaudeCode, agentsetup.OpenCode)
	program(opencode, `="2.6.6",GL="latest"`)
	told("one too old for its plugin", agentsetup.ClaudeCode)
	gone := func(name string) {
		t.Helper()
		if err := os.Remove(filepath.Join(home, name)); err != nil {
			t.Fatal(err)
		}
	}
	program(opencode, `="2.6.7",GL="latest"`)
	gone(claude)
	told("one whose program is gone, its settings and plugin left", agentsetup.OpenCode)
	if err := os.MkdirAll(filepath.Join(home, ".config/opencode"), 0o700); err != nil {
		t.Fatal(err)
	}
	program(claude, "#!/bin/sh\n")
	gone(opencode)
	told("the other's gone", agentsetup.ClaudeCode)
	program(opencode, "#!/bin/sh\n")
	agents.Links[0].Plugin = map[string][]byte{"tui.js": []byte("//")}
	if st, err := agents.Links[0].Look(); err != nil || st.State != agentsetup.Outdated {
		t.Fatalf("%+v, %v", st, err)
	}
	do(agentsetup.ClaudeCode, agentsetup.Remove)
	told("one of another engine's plugin", agentsetup.OpenCode)
	do(agentsetup.OpenCode, agentsetup.Remove)
	told("taken out")
}

// Each holds a digest that is good, so that only who asks is in the way. Every ask is refused
// as for a terminal that does not exist, and nothing is written.
func TestAgentSetupIsTheOwnersAlone(t *testing.T) {
	parallel(t)
	e, id, settings := setupEnv(t)
	owner := e.lease(trm(id), protocol.ActTerminalAttach)
	home := filepath.Dir(filepath.Dir(settings))
	openCode(t, home)
	good := map[string]string{}
	for _, one := range e.m.cfg.AgentSetup.All() {
		p, err := one.Plan(agentsetup.Install)
		if err != nil {
			t.Fatal(err)
		}
		good[one.ID()] = p.Digest
	}
	if len(good) < 2 {
		t.Fatalf("the agents are %v", good)
	}
	ended := e.lease(trm(id), protocol.ActTerminalAttach)
	ended.end()
	shared := e.lease(trm(id), protocol.ActTerminalAttach)
	shared.g.Via = "shr_x"
	other := e.createTerminal("other")
	refused := func(who string, l lease) {
		t.Helper()
		for name, digest := range good {
			for _, c := range [][2]string{{SetupState, ""}, {SetupPlanInstall, ""}, {SetupInstall, digest}, {SetupRemove, digest}} {
				if _, err := e.setupOf(l, id, name, c[0], c[1]); resource.CodeOf(err) != resource.ErrNotFound {
					t.Errorf("%s, %s of %s: %v", who, c[0], name, err)
				}
			}
		}
		if _, err := os.Lstat(filepath.Join(home, ".config")); err == nil || read(t, settings) != "{}" {
			t.Fatalf("%s wrote something", who)
		}
	}
	typist := protocol.Principal{Issuer: e.m.cfg.Owner.Issuer, Subject: "u_typist", Tenant: e.m.cfg.Owner.Tenant}
	if e.grantShare(shrB, id, typist.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	refused("a guest who may type", e.guestLease(typist, shrB, trm(id), protocol.ActTerminalAttach))
	refused("the owner through a share", shared)
	refused("the owner's view permit", e.lease(trm(id), protocol.ActTerminalView))
	refused("another terminal's permit", e.lease(trm(other), protocol.ActTerminalAttach))
	refused("a permit that ended", ended)
	e.m.cfg.AgentView = func() bool { return false }
	refused("the owner, switched off", owner)
	e.m.cfg.AgentView = nil
	refused("the owner, with no switch", owner)
	if e.m.HasAgentSetup() {
		t.Error("pages are told of it with no switch")
	}
}
