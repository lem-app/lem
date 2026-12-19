// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentplugin

import (
	"encoding/json"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"strings"
	"testing"
)

// What an installer writes is one marketplace with one plugin, each file where Claude Code
// looks for it.
func TestClaudeTree(t *testing.T) {
	read := func(name string, v any) {
		t.Helper()
		b, err := Claude.ReadFile(path.Join("claude", name))
		if err == nil {
			err = json.Unmarshal(b, v)
		}
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	var market struct {
		Name    string
		Plugins []struct{ Name, Source string }
	}
	read(".claude-plugin/marketplace.json", &market)
	if market.Name != "lem" || len(market.Plugins) != 1 || market.Plugins[0].Name != "lem-agent" || market.Plugins[0].Source != "./lem-agent" {
		t.Fatalf("the marketplace: %+v", market)
	}
	var plugin struct{ Name, Version string }
	read("lem-agent/.claude-plugin/plugin.json", &plugin)
	var hooks struct{ Modules []string }
	read("lem-agent/hooks/hooks.json", &hooks)
	if plugin.Name != "lem-agent" || plugin.Version == "" || len(hooks.Modules) != 1 {
		t.Fatalf("the plugin: %+v, %+v", plugin, hooks)
	}
	if _, err := fs.Stat(Claude, path.Join("claude/lem-agent/hooks", hooks.Modules[0])); err != nil {
		t.Fatal(err)
	}
}

func TestMod(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		if os.Getenv("LEM_REQUIRE_NODE") != "" {
			t.Fatal("no node")
		}
		t.Skip("no node")
	}
	out, err := exec.Command(node, "--test", "testdata/register.test.mjs").CombinedOutput()
	if err != nil || !strings.Contains(string(out), "pass ") {
		t.Fatalf("%v\n%s", err, out)
	}
}
