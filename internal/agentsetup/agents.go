// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"io/fs"
	"path/filepath"

	"github.com/lem-app/lem/internal/agentplugin"
)

// The agents' names, as their sessions say them.
const (
	ClaudeCode = "claude-code"
	OpenCode   = "opencode"
)

// Agent is Lem's plugin for one coding agent on this machine.
type Agent interface {
	ID() string
	Name() string
	// Here says whether the agent is on this machine.
	Here() bool
	// Found says whether its program is where Lem looks for one, the settings it leaves aside.
	Found() bool
	Look() (Status, error)
	// Plan says what an action would change, and changes nothing. Apply does it, for the digest
	// the plan gave and nothing else.
	Plan(Action) (*Plan, error)
	Apply(a Action, digest string) error
	// AddNow is for an install and an update, which are the yes to it; nil is nothing done.
	AddNow() (*Plan, error)
	// Refresh puts this engine's files where another's are. It never installs.
	Refresh() (bool, error)
	// Place is what of the agent's a removal would change, "" where nothing of the plugin is.
	Place() string
	// RemoveNow and RemoveFiles are the uninstaller's: all of it, or Lem's own part alone.
	RemoveNow() (*Plan, error)
	RemoveFiles() error
}

// links are the agents that load what stands in a folder of theirs: one more is one entry here.
var links = []kind{{
	id:       OpenCode,
	name:     "OpenCode",
	program:  "opencode",
	own:      []string{".opencode/bin"},
	packages: []string{"@opencode/cli", "opencode-ai"},
	min:      "2.6.7",
	inside:   openCodeInside,
	config: func(home string, env map[string]string) string {
		if dir := env["OPENCODE_CONFIG_DIR"]; filepath.IsAbs(dir) {
			return dir
		}
		if dir := env["XDG_CONFIG_HOME"]; filepath.IsAbs(dir) {
			return filepath.Join(dir, "opencode")
		}
		return filepath.Join(home, ".config/opencode")
	},
	plugins: "plugins",
	files:   agentplugin.OpenCode,
}}

// Agents are those Lem has a plugin for. The zero value is none.
type Agents struct {
	Claude *Setup
	Links  []*Link
}

// Of is the agents of the user whose home and environment these are, with Lem's own folder lib.
func Of(lib, home string, env map[string]string) Agents {
	plugin, err := fs.Sub(agentplugin.Claude, "claude")
	if err != nil {
		panic(err) // only for a name that is not a path
	}
	dir := env["CLAUDE_CONFIG_DIR"]
	if !filepath.IsAbs(dir) {
		dir = filepath.Join(home, ".claude")
	}
	a := Agents{Claude: &Setup{Lib: lib, ConfigDir: dir, Plugin: plugin,
		Programs: programs(home, env["PATH"], "claude", ".claude/local", ".claude/local/node_modules/.bin")}}
	for _, k := range links {
		a.Links = append(a.Links, &Link{kind: k, Lib: lib, ConfigDir: k.config(home, env),
			Programs: programs(home, env["PATH"], k.program, k.own...), Plugin: k.files()})
	}
	return a
}

func (a Agents) All() []Agent {
	var all []Agent
	if a.Claude != nil {
		all = append(all, a.Claude)
	}
	for _, l := range a.Links {
		all = append(all, l)
	}
	return all
}

// Ready is the IDs of the agents a terminal here can start with the plugin.
func (a Agents) Ready() []string {
	var ids []string
	for _, one := range a.All() {
		if st, err := one.Look(); err == nil && (st.State == Installed || st.State == Outdated) && one.Found() {
			ids = append(ids, one.ID())
		}
	}
	return ids
}

// Find is the agent of that ID, nil for none.
func (a Agents) Find(id string) Agent {
	for _, one := range a.All() {
		if one.ID() == id {
			return one
		}
	}
	return nil
}
