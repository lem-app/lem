// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/lem-app/lem/internal/agentsetup"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/install/installtest"
)

// The user's own settings, in a layout of their own that a rewrite of the file would lose.
const theirs = "{\n    \"theme\":   \"dark\",\n\t\"env\": {\"A\": \"1\"},\n  \"permissions\": { \"allow\": [ \"Bash(ls)\" ] }\n}\n"

func pluginSetup(m *installtest.Machine) *agentsetup.Setup {
	return &agentsetup.Setup{Lib: m.L.Lib(), ConfigDir: filepath.Join(m.Home, ".claude"),
		Programs: []string{filepath.Join(m.Home, ".local/bin/claude")},
		Plugin:   fstest.MapFS{"lem-agent/hooks/register.js": {Data: []byte("//")}}}
}

// claudeCode puts Claude Code where its native installer does, a link named by the version, and
// the user's settings: its version is told by the link.
func claudeCode(t *testing.T, m *installtest.Machine, version string) {
	t.Helper()
	bin := filepath.Join(m.Home, ".local/share/claude/versions", version)
	plant(t, bin, "#!/bin/sh\n")
	if err := os.Chmod(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(m.Home, ".local/bin/claude")
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(link)
	if err := os.Symlink(bin, link); err != nil {
		t.Fatal(err)
	}
	plant(t, settingsFile(m), theirs)
}

func withPlugin(m *installtest.Machine) *install.Installer {
	in := m.Installer()
	in.Agents.Claude = pluginSetup(m)
	return in
}

func settingsFile(m *installtest.Machine) string {
	return filepath.Join(m.Home, ".claude", "settings.json")
}

func installPlugin(t *testing.T, m *installtest.Machine, v string, opt install.InstallOptions) {
	t.Helper()
	opt.From, opt.CP = m.Release(spec(v)), cp
	if err := withPlugin(m).Install(ctx, opt); err != nil {
		t.Fatalf("install %s: %v\n%s", v, err, m.Lines())
	}
}

func pluginState(t *testing.T, m *installtest.Machine) agentsetup.State {
	t.Helper()
	st, err := pluginSetup(m).Look()
	if err != nil {
		t.Fatal(err)
	}
	return st.State
}

// Where Claude Code is, installing Lem adds the plugin unasked, says what it changed, and records
// the yes, so that an uninstall takes out exactly that and leaves the user's settings as they were.
func TestInstallAddsThePluginWhereClaudeIs(t *testing.T) {
	m := installtest.NewMachine(t)
	file := settingsFile(m)
	claudeCode(t, m, "2.1.400")
	installPlugin(t, m, "0.1.0", install.InstallOptions{})
	out := m.Lines()
	for _, want := range []string{
		"added Lem's plugin to Claude Code; in " + file + ":\n",
		`  extraKnownMarketplaces: {"lem": {"source":{"source":"directory","path":"` + lib(m, "agent/claude") + `"}}}` + "\n",
		`  enabledPlugins: {"lem-agent@lem": true}` + "\n",
		"to take it out: lem plugin remove claude-code\n",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("not said: %q\n%s", want, out)
		}
	}
	for _, q := range m.Prompt.Asked {
		if strings.Contains(q, "plugin") || strings.Contains(q, "Claude") {
			t.Errorf("asked: %q", q)
		}
	}
	if got := pluginState(t, m); got != agentsetup.Installed {
		t.Fatalf("state %s", got)
	}
	if _, err := os.Stat(lib(m, "agent/claude.json")); err != nil {
		t.Fatalf("the yes is not recorded: %v", err)
	}
	// The user's text is still there, line by line and in order, in the new file.
	got := m.Read(".claude/settings.json")
	at := 0
	for _, l := range strings.Split(strings.TrimSuffix(theirs, "}\n"), "\n") {
		i := strings.Index(got[at:], l)
		if i < 0 {
			t.Fatalf("%q is not kept in\n%s", l, got)
		}
		at += i + len(l)
	}
	// Installing again changes nothing and says nothing of it.
	m.Out.Reset()
	installPlugin(t, m, "0.1.0", install.InstallOptions{})
	if strings.Contains(m.Lines(), "plugin") || m.Read(".claude/settings.json") != got {
		t.Fatalf("again:\n%s", m.Lines())
	}
	m.Out.Reset()
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if !strings.Contains(m.Lines(), "out of Claude Code's settings, "+file) || !strings.Contains(m.Lines(), "removed Lem's plugin from Claude Code ("+file+")") {
		t.Errorf("uninstall:\n%s", m.Lines())
	}
	if got := m.Read(".claude/settings.json"); got != theirs {
		t.Fatalf("after uninstall the settings are\n%s", got)
	}
	if _, err := os.Lstat(m.L.Lib()); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s is still there: %v", m.L.Lib(), err)
	}
}

// Without Claude Code, or with --no-plugin, nothing of the plugin is written or said, by the engine
// that the install starts neither.
func TestInstallWithoutClaudeOrWithNoPluginAddsNothing(t *testing.T) {
	for _, c := range []struct {
		name   string
		claude bool
		opt    install.InstallOptions
	}{
		{"no claude", false, install.InstallOptions{}},
		{"--no-plugin", true, install.InstallOptions{NoPlugin: true}},
	} {
		m := installtest.NewMachine(t)
		if c.claude {
			claudeCode(t, m, "2.1.400")
		}
		starts := addsAtStart(t, m)
		installPlugin(t, m, "0.1.0", c.opt)
		if *starts == 0 {
			t.Errorf("%s: no engine was started", c.name)
		}
		if strings.Contains(m.Lines(), "plugin") || strings.Contains(m.Lines(), "Claude") {
			t.Errorf("%s: said\n%s", c.name, m.Lines())
		}
		if _, err := os.Lstat(lib(m, "agent/claude")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s: %s: %v", c.name, lib(m, "agent/claude"), err)
		}
		if c.claude && m.Read(".claude/settings.json") != theirs {
			t.Errorf("%s: settings changed", c.name)
		}
		if _, err := os.Lstat(filepath.Join(m.Home, ".claude")); !c.claude && !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s: Claude's folder was made", c.name)
		}
	}
}

// addsAtStart has each engine that starts add the plugin as Lem's own does, and counts them.
func addsAtStart(t *testing.T, m *installtest.Machine) *int {
	starts := 0
	m.Sys.Behave = func(string) installtest.Engine {
		return installtest.Engine{Connects: true, OnStart: func(string, int) {
			starts++
			if _, err := pluginSetup(m).AddNow(); err != nil {
				t.Errorf("the engine: %v", err)
			}
		}}
	}
	return &starts
}

// --no-plugin holds for every update and install after it, and goes with an uninstall.
func TestNoPluginIsRemembered(t *testing.T) {
	m := installtest.NewMachine(t)
	claudeCode(t, m, "2.1.400")
	starts := addsAtStart(t, m)
	installPlugin(t, m, "0.1.0", install.InstallOptions{NoPlugin: true})
	if err := withPlugin(m).Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatalf("update: %v\n%s", err, m.Lines())
	}
	installPlugin(t, m, "0.2.0", install.InstallOptions{})
	installPlugin(t, m, "0.3.0", install.InstallOptions{})
	if *starts < 3 || strings.Contains(m.Lines(), "plugin") || m.Read(".claude/settings.json") != theirs {
		t.Fatalf("%d starts:\n%s", *starts, m.Lines())
	}
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if _, err := os.Lstat(m.L.Lib()); !errors.Is(err, os.ErrNotExist) || strings.Contains(m.Lines(), "plugin") {
		t.Fatalf("%s is still there: %v\n%s", m.L.Lib(), err, m.Lines())
	}
	installPlugin(t, m, "0.3.0", install.InstallOptions{})
	if pluginState(t, m) != agentsetup.Installed {
		t.Fatalf("not added:\n%s", m.Lines())
	}
}

// --no-plugin over an older version is recorded before that update's engine starts.
func TestNoPluginOverAnOlderVersion(t *testing.T) {
	m := installtest.NewMachine(t)
	installPlugin(t, m, "0.1.0", install.InstallOptions{})
	claudeCode(t, m, "2.1.400")
	starts := addsAtStart(t, m)
	installPlugin(t, m, "0.2.0", install.InstallOptions{NoPlugin: true})
	if *starts == 0 || m.Read(".claude/settings.json") != theirs {
		t.Fatalf("%d starts:\n%s", *starts, m.Lines())
	}
}

// --no-plugin is recorded before an update that was cut short is finished, wherever that was.
func TestNoPluginOverAnUpdateCutShort(t *testing.T) {
	cut := errors.New("cut short")
	switched := false
	for n := 1; ; n++ {
		m := installtest.NewMachine(t)
		installPlugin(t, m, "0.1.0", install.InstallOptions{})
		claudeCode(t, m, "2.1.400")
		addsAtStart(t, m)
		in, left, at := withPlugin(m), n, ""
		install.SetHook(in, func(step string) error {
			if left--; left == 0 {
				at = step
				return cut
			}
			return nil
		})
		from := m.Release(spec("0.2.0"))
		if err := in.Update(ctx, install.UpdateOptions{From: from}); !errors.Is(err, cut) {
			break
		}
		if m.Read(".claude/settings.json") != theirs {
			continue // it was added before the no
		}
		switched = switched || at == "switched"
		if err := withPlugin(m).Install(ctx, install.InstallOptions{From: from, CP: cp, NoPlugin: true}); err != nil {
			t.Fatalf("%s: %v\n%s", at, err, m.Lines())
		}
		if m.Read(".claude/settings.json") != theirs {
			t.Errorf("cut short at %q, then --no-plugin: added\n%s", at, m.Lines())
		}
	}
	if !switched {
		t.Fatal("no update was cut short after the switch")
	}
}

// Why an agent has no plugin is said once, though an install over an older version is an update too.
func TestWhyNotIsSaidOnce(t *testing.T) {
	m := installtest.NewMachine(t)
	installPlugin(t, m, "0.1.0", install.InstallOptions{})
	openCode(t, m, "2.6.6")
	m.Out.Reset()
	if err := withAgents(m).Install(ctx, install.InstallOptions{From: m.Release(spec("0.2.0")), CP: cp}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if n := strings.Count(m.Lines(), "note: Lem's plugin was not added to OpenCode"); n != 1 {
		t.Fatalf("said %d times:\n%s", n, m.Lines())
	}
}

// An install and an update say what they changed, though the engine they start would have added the
// plugin as well.
func TestWhatIsAddedIsSaid(t *testing.T) {
	said := func(m *installtest.Machine) {
		t.Helper()
		if strings.Count(m.Lines(), "added Lem's plugin to Claude Code; in ") != 1 || pluginState(t, m) != agentsetup.Installed {
			t.Errorf("not said:\n%s", m.Lines())
		}
	}
	m := installtest.NewMachine(t)
	claudeCode(t, m, "2.1.400")
	addsAtStart(t, m)
	installPlugin(t, m, "0.1.0", install.InstallOptions{})
	said(m)

	older := func() *installtest.Machine {
		m := installtest.NewMachine(t)
		installPlugin(t, m, "0.1.0", install.InstallOptions{})
		claudeCode(t, m, "2.1.400")
		addsAtStart(t, m)
		return m
	}
	m = older()
	installPlugin(t, m, "0.2.0", install.InstallOptions{})
	said(m)
	m = older()
	if err := withPlugin(m).Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	said(m)
}

// Settings that cannot be changed safely are left byte for byte; the install says why and how
// to add the plugin later, and succeeds.
func TestInstallLeavesReadOnlySettings(t *testing.T) {
	m := installtest.NewMachine(t)
	file := settingsFile(m)
	claudeCode(t, m, "2.1.400")
	if err := os.Chmod(file, 0o400); err != nil {
		t.Fatal(err)
	}
	installPlugin(t, m, "0.1.0", install.InstallOptions{})
	out := m.Lines()
	if !strings.Contains(out, "note: Lem's plugin was not added to Claude Code: "+file+" is read-only. To add it later, choose Agent view in a terminal's menu in the dashboard.") ||
		!strings.Contains(out, "Lem 0.1.0 is installed and running") {
		t.Fatalf("%s", out)
	}
	if fi, _ := os.Stat(file); m.Read(".claude/settings.json") != theirs || fi.Mode().Perm() != 0o400 {
		t.Fatalf("settings changed: %v", fi.Mode())
	}
	if _, err := os.Lstat(lib(m, "agent")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s: %v", lib(m, "agent"), err)
	}
}

// A plugin the user took out stays out: neither an update nor installing again brings it back.
func TestInstallKeepsARemovedPluginOut(t *testing.T) {
	m := installtest.NewMachine(t)
	claudeCode(t, m, "2.1.400")
	installPlugin(t, m, "0.1.0", install.InstallOptions{})
	set := pluginSetup(m)
	p, err := set.Plan(agentsetup.Remove)
	if err == nil {
		err = set.Apply(agentsetup.Remove, p.Digest) // as lem plugin remove does
	}
	if err != nil {
		t.Fatal(err)
	}
	if m.Read(".claude/settings.json") != theirs {
		t.Fatal("not removed")
	}
	starts := addsAtStart(t, m)
	if err := withPlugin(m).Update(ctx, install.UpdateOptions{From: m.Release(spec("0.2.0"))}); err != nil || *starts == 0 {
		t.Fatalf("update, %d starts: %v\n%s", *starts, err, m.Lines())
	}
	if done, err := set.Refresh(); done || err != nil {
		t.Fatalf("refreshed: %v %v", done, err)
	}
	m.Out.Reset()
	installPlugin(t, m, "0.2.0", install.InstallOptions{})
	if strings.Contains(m.Lines(), "plugin") || m.Read(".claude/settings.json") != theirs || pluginState(t, m) != agentsetup.NotInstalled {
		t.Fatalf("brought back:\n%s", m.Lines())
	}
	// Uninstalling says nothing of a plugin that is not there, and leaves nothing of Lem's.
	m.Out.Reset()
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if strings.Contains(m.Lines(), "plugin") {
		t.Errorf("%s", m.Lines())
	}
	if _, err := os.Lstat(m.L.Lib()); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s is still there: %v", m.L.Lib(), err)
	}
}

// openCode puts the program where its own installer does, or npm for a version that can be told.
func openCode(t *testing.T, m *installtest.Machine, version string) {
	t.Helper()
	bin := filepath.Join(m.Home, ".opencode/bin/opencode")
	if version != "" {
		pkg := filepath.Join(m.Home, ".npm-global/lib/node_modules/@opencode/cli")
		plant(t, filepath.Join(pkg, "package.json"), `{"name":"@opencode/cli","version":"`+version+`"}`)
		link := filepath.Join(m.Home, ".npm-global/bin/opencode")
		bin = filepath.Join(pkg, "bin/opencode.exe")
		if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(bin, link); err != nil {
			t.Fatal(err)
		}
	}
	plant(t, bin, "#!/bin/sh\n")
	if err := os.Chmod(bin, 0o755); err != nil {
		t.Fatal(err)
	}
}

func openCodeLink(m *installtest.Machine) string {
	return filepath.Join(m.Home, ".config/opencode/plugins/lem-agent")
}

// withAgents is an installer that finds what is in the machine's home, and what PATH names not.
func withAgents(m *installtest.Machine) *install.Installer {
	in := m.Installer()
	in.Agents = agentsetup.Of(m.L.Lib(), m.Home, nil)
	return in
}

// Each agent there gets its own plugin and its own words, and an uninstall takes out each.
func TestInstallAddsThePluginToEachAgent(t *testing.T) {
	for _, claude := range []bool{false, true} {
		m := installtest.NewMachine(t)
		openCode(t, m, "")
		plant(t, filepath.Join(m.Home, ".config/opencode/opencode.json"), "{ // theirs\n}")
		if claude {
			claudeCode(t, m, "2.1.400")
		}
		if err := withAgents(m).Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		link := openCodeLink(m)
		if !strings.Contains(m.Lines(), "added Lem's plugin to OpenCode: "+link+" links to "+lib(m, "agent/opencode")+"\nto take it out: lem plugin remove opencode\n") {
			t.Errorf("not said:\n%s", m.Lines())
		}
		if to, err := os.Readlink(link); err != nil || to != lib(m, "agent/opencode") {
			t.Fatalf("%q %v", to, err)
		}
		if strings.Contains(m.Lines(), "to Claude Code") != claude {
			t.Errorf("claude %v:\n%s", claude, m.Lines())
		}
		m.Out.Reset()
		if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		if !strings.Contains(m.Lines(), "It also takes Lem's plugin out of OpenCode, "+link+".") || !strings.Contains(m.Lines(), "removed Lem's plugin from OpenCode ("+link+")") {
			t.Errorf("uninstall:\n%s", m.Lines())
		}
		if _, err := os.Lstat(filepath.Dir(link)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("the folder Lem made is still there: %v", err)
		}
		if m.Read(".config/opencode/opencode.json") != "{ // theirs\n}" || claude && m.Read(".claude/settings.json") != theirs {
			t.Error("the user's settings were changed")
		}
		if _, err := os.Lstat(m.L.Lib()); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s is still there: %v", m.L.Lib(), err)
		}
	}
}

// Why one agent cannot have it is said, and stops neither the other nor the install.
func TestInstallSaysWhyAnAgentHasNoPlugin(t *testing.T) {
	for _, old := range []bool{false, true} {
		m := installtest.NewMachine(t)
		claudeCode(t, m, "2.1.400")
		link := openCodeLink(m)
		why := "note: Lem's plugin was not added to OpenCode: " + link + " is there already and is not Lem's, so Lem leaves it alone: move it away, then run lem plugin add opencode.\n"
		if old {
			openCode(t, m, "2.6.6")
			why = "note: Lem's plugin was not added to OpenCode: OpenCode 2.6.6 is too old for it, and 2.6.7 or later is needed: update OpenCode, then run lem plugin add opencode.\n"
		} else {
			openCode(t, m, "2.6.7")
			plant(t, link, "theirs")
		}
		if err := withAgents(m).Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		if !strings.Contains(m.Lines(), why) || !strings.Contains(m.Lines(), "added Lem's plugin to Claude Code") {
			t.Errorf("old %v:\n%s", old, m.Lines())
		}
		if _, err := os.Lstat(lib(m, "agent/opencode")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("old %v: %v", old, err)
		}
		if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil || strings.Contains(m.Lines(), "from OpenCode") {
			t.Fatalf("%v\n%s", err, m.Lines())
		}
		if !old && m.Read(".config/opencode/plugins/lem-agent") != "theirs" {
			t.Error("the user's file was changed")
		}
	}
}

// A link that cannot be taken out is said, with where it is, and stops no uninstall.
func TestUninstallSaysWhatItLeaves(t *testing.T) {
	m := installtest.NewMachine(t)
	openCode(t, m, "")
	if err := withAgents(m).Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	link := openCodeLink(m)
	moved := filepath.Join(m.Home, "dotfiles")
	if err := os.Rename(filepath.Dir(link), moved); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(moved, filepath.Dir(link)); err != nil {
		t.Fatal(err)
	}
	if err := m.Installer().Uninstall(ctx, install.UninstallOptions{Yes: true}); err != nil {
		t.Fatalf("%v\n%s", err, m.Lines())
	}
	if !strings.Contains(m.Lines(), "note: Lem's plugin was not taken out of OpenCode: ") || !strings.Contains(m.Lines(), "Remove the link "+link+" if it is there.") ||
		strings.Contains(m.Lines(), "lem plugin add opencode") {
		t.Errorf("%s", m.Lines())
	}
	if _, err := os.Readlink(filepath.Join(moved, "lem-agent")); err != nil {
		t.Errorf("removed through the link: %v", err)
	}
	if _, err := os.Lstat(m.L.Lib()); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("%s is still there: %v", m.L.Lib(), err)
	}
}

type refused struct{}

func (refused) Enroll(context.Context, string, string) error {
	return errors.New("enroll: this line was already used: make a new one in Lem and run that")
}

// The plugin comes only once the machine is enrolled and Lem runs: an install that stops short,
// refused or waiting on a step, leaves Claude's settings as they were.
func TestInstallAddsThePluginOnlyOnceEnrolled(t *testing.T) {
	for _, how := range []string{"refused", "waiting"} {
		m := installtest.NewMachine(t)
		claudeCode(t, m, "2.1.400")
		in := withPlugin(m)
		if how == "refused" {
			in.Enroll = refused{}
		} else {
			m.Enroll.NeedsTerm = true
		}
		if err := in.Install(ctx, install.InstallOptions{From: m.Release(spec("0.1.0")), CP: cp}); err == nil {
			t.Fatalf("%s: installed and enrolled", how)
		}
		if strings.Contains(m.Lines(), "plugin") || m.Read(".claude/settings.json") != theirs {
			t.Errorf("%s: the plugin was added:\n%s", how, m.Lines())
		}
		if _, err := os.Lstat(lib(m, "agent")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s: %s: %v", how, lib(m, "agent"), err)
		}
	}
}

// Where it cannot be added unasked, the note says why and what the user can do: a Claude Code
// whose version cannot be told goes to the dashboard, which asks; another marketplace called lem
// is the user's to settle, as the dashboard would refuse it too.
func TestInstallSaysWhyThePluginWasNotAdded(t *testing.T) {
	m := installtest.NewMachine(t)
	claudeCode(t, m, "2.1.400")
	link := filepath.Join(m.Home, ".local/bin/claude")
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	plant(t, link, "#!/bin/sh\n") // as a Homebrew cask's: no version to be read
	if err := os.Chmod(link, 0o755); err != nil {
		t.Fatal(err)
	}
	installPlugin(t, m, "0.1.0", install.InstallOptions{})
	if !strings.Contains(m.Lines(), "note: Lem's plugin was not added to Claude Code: Claude Code's version cannot be told, and 2.1.336 or later is needed. To add it later, choose Agent view in a terminal's menu in the dashboard.") ||
		m.Read(".claude/settings.json") != theirs {
		t.Fatalf("%s", m.Lines())
	}

	m = installtest.NewMachine(t)
	claudeCode(t, m, "2.1.400")
	other := `{"extraKnownMarketplaces": {"lem": {"source": {"source": "github", "repo": "x/lem"}}}}`
	plant(t, settingsFile(m), other)
	installPlugin(t, m, "0.1.0", install.InstallOptions{})
	out := m.Lines()
	if !strings.Contains(out, "note: Lem's plugin was not added to Claude Code: Claude's settings already have another marketplace called lem. Removing that \"lem\" marketplace from "+settingsFile(m)+" lets a later lem install add it.") ||
		strings.Contains(out, "dashboard") || m.Read(".claude/settings.json") != other {
		t.Fatalf("%s", out)
	}
}
