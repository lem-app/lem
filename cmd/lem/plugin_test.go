// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"io"
	"log"
	"os"
	"path/filepath"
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

// The embedded plugin goes where Lem's own folder is, and lem plugin says so and takes it out;
// nothing at the command line adds it.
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
	s := agentSetup(environment())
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
	says("broken (files)")
	refreshAgentPlugin(log.New(os.Stderr, "", 0), s)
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
