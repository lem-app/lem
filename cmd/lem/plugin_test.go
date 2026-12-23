// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/agentsetup"
	"github.com/lem-app/lem/internal/install/installtest"
)

type writeWhileAsked struct {
	*installtest.Prompter
	do func()
}

func (p *writeWhileAsked) Confirm(q string) (bool, error) {
	p.do()
	return p.Prompter.Confirm(q)
}

// The embedded plugin goes where Lem's own folder is, and lem plugin says so and takes it out.
func TestLemPlugin(t *testing.T) {
	home, err := filepath.EvalSymlinks(filepath.Dir(stateHome(t)))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("CLAUDE_CONFIG_DIR", "")
	t.Setenv("PATH", "")
	file := filepath.Join(home, ".claude", "settings.json")
	for _, d := range []string{filepath.Dir(file), filepath.Join(home, ".local/lib/lem")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(file, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	says := func(want string) {
		t.Helper()
		if code, out, errs := lem(t, "plugin"); code != 0 || !strings.Contains(out, want) {
			t.Fatalf("%d %q %q, want %q", code, out, errs, want)
		}
	}
	says("not installed")
	if code, _, _ := lem(t, "plugin", "install"); code != 2 {
		t.Fatalf("lem plugin install: %d", code)
	}
	agents := agentsHere(environment())
	s := agents.Claude
	p, err := s.Plan(agentsetup.Install)
	if err == nil {
		err = s.Apply(agentsetup.Install, p.Digest)
	}
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{".claude-plugin/marketplace.json", "lem-agent/.claude-plugin/plugin.json", "lem-agent/hooks/hooks.json", "lem-agent/hooks/register.js"} {
		if _, err := os.Stat(filepath.Join(home, ".local/lib/lem/agent/claude", f)); err != nil {
			t.Error(err)
		}
	}
	says("plugin: installed\n")
	js := filepath.Join(home, ".local/lib/lem/agent/claude/lem-agent/hooks/register.js")
	if err := os.WriteFile(js, []byte("// the last engine's"), 0o600); err != nil {
		t.Fatal(err)
	}
	says("plugin: broken, run lem plugin add claude-code\n")
	updateAgentPlugins(log.New(os.Stderr, "", 0), agents)
	says("plugin: installed\n")
	before, _ := os.ReadFile(file)
	ask := &installtest.Prompter{Tty: true, Answers: []bool{false, true, true}}
	deps := func(io.Reader, io.Writer, string) (*installDeps, error) { return &installDeps{prompt: ask}, nil }
	shown := func(out string) {
		t.Helper()
		for _, want := range []string{file, `enabledPlugins: {"lem-agent@lem": true}`, `extraKnownMarketplaces: {"lem": {`, `"directory"`, s.Lib + "/agent/claude"} {
			if !strings.Contains(out, want) {
				t.Errorf("not shown: %s in %s", want, out)
			}
		}
	}
	code, out, errs := lemWith(deps, "plugin", "remove")
	if b, _ := os.ReadFile(file); code != 1 || len(ask.Asked) != 1 || string(b) != string(before) {
		t.Fatalf("declined: %d %q %q %s", code, out, errs, b)
	}
	shown(out)
	// Changed while the question stands.
	slow := &writeWhileAsked{Prompter: ask, do: func() { _ = os.WriteFile(file, append(before, '\n'), 0o600) }}
	late := func(io.Reader, io.Writer, string) (*installDeps, error) { return &installDeps{prompt: slow}, nil }
	if code, out, _ := lemWith(late, "plugin", "remove"); code != 1 {
		t.Fatalf("other settings than shown: %d %q", code, out)
	}
	if b, _ := os.ReadFile(file); string(b) != string(before)+"\n" {
		t.Fatalf("%q", b)
	}
	if err := os.WriteFile(file, before, 0o600); err != nil {
		t.Fatal(err)
	}
	if code, out, errs = lemWith(deps, "plugin", "remove"); code != 0 {
		t.Fatalf("%d %q %q", code, out, errs)
	}
	shown(out)
	says("not installed")
	if b, _ := os.ReadFile(file); string(b) != "{}\n" {
		t.Fatalf("%q", b)
	}
	if code, _, errs := lem(t, "plugin", "remove", "--yes"); code != 1 || !strings.Contains(errs, "not installed") {
		t.Fatalf("%d %q", code, errs)
	}
}

// lem plugin says how it is with each agent, adds and removes one by its name, and removes all.
func TestLemPluginForEachAgent(t *testing.T) {
	home, err := filepath.EvalSymlinks(filepath.Dir(stateHome(t)))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	for _, name := range []string{"CLAUDE_CONFIG_DIR", "OPENCODE_CONFIG_DIR", "XDG_CONFIG_HOME", "PATH"} {
		t.Setenv(name, "")
	}
	pkg := filepath.Join(home, ".npm-global/lib/node_modules/@opencode/cli")
	for _, d := range []string{filepath.Join(home, ".local/lib/lem"), filepath.Join(pkg, "bin"), filepath.Join(home, ".npm-global/bin")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	version := func(v string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(pkg, "package.json"), []byte(`{"name":"@opencode/cli","version":"`+v+`"}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	does := func(code int, out, errs string, args ...string) {
		t.Helper()
		if c, o, e := lem(t, append([]string{"plugin"}, args...)...); c != code || o != out || e != errs {
			t.Fatalf("lem plugin %s: %d\n%s\n%s\nwant %d\n%s\n%s", strings.Join(args, " "), c, o, e, code, out, errs)
		}
	}
	link, folder := filepath.Join(home, ".config/opencode/plugins/lem-agent"), filepath.Join(home, ".local/lib/lem/agent/opencode")
	const noClaude = "Claude Code plugin: Claude Code was not found\n"
	does(0, noClaude+"OpenCode plugin: OpenCode was not found\n", "")
	does(1, "", "lem plugin add: OpenCode was not found on this machine: install it, then run lem plugin add opencode\n", "add", "opencode")
	if _, out, _ := lem(t, "status"); strings.Contains(out, "plugin") {
		t.Fatalf("status of no agent: %s", out)
	}

	version("2.6.6")
	if err := os.WriteFile(filepath.Join(pkg, "bin/opencode.exe"), []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(pkg, "bin/opencode.exe"), filepath.Join(home, ".npm-global/bin/opencode")); err != nil {
		t.Fatal(err)
	}
	const old = "OpenCode 2.6.6 is too old for it, and 2.6.7 or later is needed: update OpenCode, then run lem plugin add opencode\n"
	does(0, noClaude+"OpenCode plugin: not installed, needs OpenCode 2.6.7 or later\n", "")
	does(1, "", "lem plugin add: "+old, "add", "opencode")
	version("2.6.7")
	does(0, noClaude+"OpenCode plugin: not installed\n", "")
	added := "added Lem's plugin to OpenCode: " + link + " links to " + folder + "\nto take it out: lem plugin remove opencode\n"
	does(0, added, "", "add", "opencode")
	does(0, noClaude+"OpenCode plugin: installed\n", "")
	if _, out, _ := lem(t, "status"); !strings.Contains(out, "\nOpenCode plugin: installed\n") || strings.Contains(out, "Claude") {
		t.Fatalf("status: %s", out)
	}
	does(0, "Lem's plugin is already in OpenCode\n", "", "add", "opencode")
	version("2.6.6")
	const needs = "OpenCode plugin: installed, needs OpenCode 2.6.7 or later\n"
	does(0, noClaude+needs, "")
	if _, out, _ := lem(t, "status"); !strings.Contains(out, "\n"+needs) {
		t.Fatalf("status: %s", out)
	}
	version("nightly") // cannot be told
	does(0, noClaude+"OpenCode plugin: installed\n", "")
	version("2.6.7")
	if err := os.WriteFile(filepath.Join(folder, "tui.js"), []byte("//"), 0o600); err != nil {
		t.Fatal(err)
	}
	does(0, noClaude+"OpenCode plugin: broken, run lem plugin add opencode\n", "")
	does(0, added, "", "add", "opencode")
	shown := "This takes the plugin out of OpenCode: it deletes the link " + link + ".\nIt deletes " + folder + ".\n"
	does(0, shown+"removed from OpenCode\n", "", "remove", "opencode", "--yes")
	does(0, noClaude+"OpenCode plugin: not installed\n", "")
	does(1, "", "lem plugin remove: it is not installed\n", "remove", "--yes", "opencode")

	// Both, by one question.
	if err := os.Mkdir(filepath.Join(home, ".claude"), 0o700); err != nil {
		t.Fatal(err)
	}
	does(0, added, "", "add", "opencode")
	if code, out, errs := lem(t, "plugin", "add", "claude-code"); code != 0 || !strings.Contains(out, "added Lem's plugin to Claude Code; in ") {
		t.Fatalf("%d %q %q", code, out, errs)
	}
	does(0, "Claude Code plugin: installed\nOpenCode plugin: installed\n", "")
	ask := &installtest.Prompter{Tty: true, Answers: []bool{true}}
	deps := func(io.Reader, io.Writer, string) (*installDeps, error) { return &installDeps{prompt: ask}, nil }
	code, out, errs := lemWith(deps, "plugin", "remove")
	if code != 0 || len(ask.Asked) != 1 || !strings.Contains(out, shown) || !strings.HasSuffix(out, "removed from Claude Code\nremoved from OpenCode\n") {
		t.Fatalf("%d %q %q %q", code, ask.Asked, out, errs)
	}
	does(0, "Claude Code plugin: not installed\nOpenCode plugin: not installed\n", "")
	does(2, "", "lem plugin add: Lem has no plugin for \"pi\"; it has one for claude-code and opencode\n", "add", "pi")
	for _, args := range [][]string{{"plugin", "add"}, {"plugin", "add", "opencode", "claude-code"}, {"plugin", "add", "opencode", "--yes"}, {"plugin", "opencode"}} {
		if code, _, _ := lem(t, args...); code != 2 {
			t.Errorf("%v: %d", args, code)
		}
	}
}

// An engine that starts after an update adds the plugin where an agent has none, says so in a line,
// and leaves out what the user said no to until they add it themselves.
func TestAnUpdateAddsThePlugin(t *testing.T) {
	home, err := filepath.EvalSymlinks(filepath.Dir(stateHome(t)))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	for _, name := range []string{"CLAUDE_CONFIG_DIR", "OPENCODE_CONFIG_DIR", "XDG_CONFIG_HOME", "PATH"} {
		t.Setenv(name, "")
	}
	lib, program := filepath.Join(home, ".local/lib/lem"), filepath.Join(home, ".opencode/bin/opencode")
	starts := func(want string) {
		t.Helper()
		var out bytes.Buffer
		updateAgentPlugins(log.New(&out, "", 0), agentsHere(environment()))
		if out.String() != want {
			t.Fatalf("the log: %q, want %q", out.String(), want)
		}
	}
	listed := func(want string) {
		t.Helper()
		if code, out, errs := lem(t, "plugin"); code != 0 || !strings.HasSuffix(out, "OpenCode plugin: "+want+"\n") {
			t.Fatalf("%d %q %q, want %q", code, out, errs, want)
		}
	}
	does := func(args ...string) {
		t.Helper()
		if code, out, errs := lem(t, append([]string{"plugin"}, args...)...); code != 0 {
			t.Fatalf("%v: %d %q %q", args, code, out, errs)
		}
	}
	const added = "agent plugin: opencode: added\n"

	starts("") // no agent, and no Lem folder either
	for _, d := range []string{lib, filepath.Dir(program)} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	starts("")
	if err := os.WriteFile(program, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	starts(added)
	listed("installed")
	starts("")

	does("remove", "opencode", "--yes")
	starts("")
	listed("not installed")
	does("add", "opencode")
	starts("")
	listed("installed")

	does("remove", "opencode", "--yes")
	does("add", "opencode")
	if err := agentsetup.Decline(lib); err != nil { // as lem install --no-plugin does
		t.Fatal(err)
	}
	starts("")
	listed("installed")
	if _, err := agentsHere(environment()).Find("opencode").RemoveNow(); err != nil {
		t.Fatal(err)
	}
	starts("")
	listed("not installed")
	does("add", "opencode")
	starts("")
	listed("installed")

	// Something else in its place is said, and is no reason not to start.
	does("remove", "opencode", "--yes")
	if err := os.RemoveAll(filepath.Join(lib, "agent")); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(home, ".config/opencode/plugins/lem-agent")
	if err := os.MkdirAll(link, 0o700); err != nil {
		t.Fatal(err)
	}
	starts("agent plugin: opencode: not added: " + link + " is there already and is not Lem's, so Lem leaves it alone: move it away, then run lem plugin add opencode\n")
}

// blocked is a log nothing can be written to until it is let go.
type blocked struct {
	bytes.Buffer
	asked, free chan struct{}
}

func (b *blocked) Write(p []byte) (int, error) {
	close(b.asked)
	<-b.free
	return b.Buffer.Write(p)
}

func agentsAt(t *testing.T) (home string) {
	t.Helper()
	home, err := filepath.EvalSymlinks(filepath.Dir(stateHome(t)))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	for _, name := range []string{"CLAUDE_CONFIG_DIR", "OPENCODE_CONFIG_DIR", "XDG_CONFIG_HOME", "PATH"} {
		t.Setenv(name, "")
	}
	for _, d := range []string{".local/lib/lem", ".opencode/bin"} {
		if err := os.MkdirAll(filepath.Join(home, d), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(home, ".opencode/bin/opencode"), []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	return home
}

// The engine starts while its plugins are still being seen to, and one that breaks is no end of it.
func TestThePluginsHoldUpNoEngine(t *testing.T) {
	home := agentsAt(t)
	out := &blocked{asked: make(chan struct{}), free: make(chan struct{})}
	settle := startAgentPlugins(log.New(out, "", 0), agentsHere(environment()))
	<-out.asked
	settle() // it is stuck, and is not waited for
	close(out.free)

	claude := filepath.Join(home, ".local/bin/2.1.400")
	if err := os.MkdirAll(filepath.Dir(claude), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(claude, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	var said bytes.Buffer
	none := &agentsetup.Setup{Lib: filepath.Join(home, ".local/lib/lem"), ConfigDir: filepath.Join(home, ".claude"), Programs: []string{claude}}
	startAgentPlugins(log.New(&said, "", 0), agentsetup.Agents{Claude: none})()
	if !strings.HasPrefix(said.String(), "agent plugins: ") {
		t.Fatalf("%q", said.String())
	}
}

// Two engines that start at once, or one and an install, leave the plugin whole.
func TestTwoAtOnceAddOnePlugin(t *testing.T) {
	for range 20 {
		agentsAt(t)
		var one, two bytes.Buffer
		first := startAgentPlugins(log.New(&one, "", 0), agentsHere(environment()))
		second := startAgentPlugins(log.New(&two, "", 0), agentsHere(environment()))
		first()
		second()
		if n := strings.Count(one.String()+two.String(), ": added\n"); n != 1 {
			t.Fatalf("added %d times: %q %q", n, one.String(), two.String())
		}
		if code, out, errs := lem(t, "plugin"); code != 0 || !strings.HasSuffix(out, "OpenCode plugin: installed\n") {
			t.Fatalf("%d %q %q", code, out, errs)
		}
	}
}

// The plugin goes where the user's own OpenCode reads it, which their shell may say.
func TestLemPluginAddGoesWhereOpenCodeReads(t *testing.T) {
	for name, below := range map[string]string{"OPENCODE_CONFIG_DIR": "", "XDG_CONFIG_HOME": "opencode"} {
		home, err := filepath.EvalSymlinks(filepath.Dir(stateHome(t)))
		if err != nil {
			t.Fatal(err)
		}
		t.Setenv("HOME", home)
		for _, other := range []string{"CLAUDE_CONFIG_DIR", "OPENCODE_CONFIG_DIR", "XDG_CONFIG_HOME", "PATH"} {
			t.Setenv(other, "")
		}
		own := filepath.Join(home, "own")
		t.Setenv(name, own)
		program := filepath.Join(home, ".opencode/bin/opencode")
		for _, d := range []string{filepath.Join(home, ".local/lib/lem"), filepath.Dir(program)} {
			if err := os.MkdirAll(d, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(program, []byte("#!/bin/sh\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		if code, out, errs := lem(t, "plugin", "add", "opencode"); code != 0 {
			t.Fatalf("%s: %d %q %q", name, code, out, errs)
		}
		if _, err := os.Stat(filepath.Join(own, below, "plugins/lem-agent/tui.js")); err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if _, err := os.Lstat(filepath.Join(home, ".config")); err == nil {
			t.Errorf("%s: something is in ~/.config", name)
		}
	}
}

// What an agent's entry asks of the environment and is not in envKeys would be never set.
func TestTheEnvironmentHasWhatTheAgentsAskOfIt(t *testing.T) {
	files, err := filepath.Glob("../../internal/agentsetup/*.go")
	if err != nil {
		t.Fatal(err)
	}
	asked := map[string]bool{}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		uses := strings.Count(string(b), "env[")
		names := regexp.MustCompile(`env\["([^"]+)"\]`).FindAllStringSubmatch(string(b), -1)
		if len(names) != uses {
			t.Errorf("%s asks for a variable by something else than its name", f)
		}
		for _, m := range names {
			asked[m[1]] = true
		}
	}
	if len(asked) < 4 {
		t.Fatalf("found only %v", asked)
	}
	for name := range asked {
		t.Setenv(name, "/"+name)
		if environment()[name] != "/"+name {
			t.Errorf("envKeys lacks %s", name)
		}
	}
}
