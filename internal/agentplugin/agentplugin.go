// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package agentplugin holds what a coding agent is given so that it tells Lem's engine of its
// session.
package agentplugin

import (
	"embed"
	"path"
)

// Claude is a plugin marketplace for Claude Code, a directory tree below "claude": the
// marketplace "lem" with the one plugin "lem-agent".
//
//go:embed all:claude
var Claude embed.FS

// openCode is a plugin for OpenCode's terminal program; shared is what the adapters of more than
// one agent have in common.
//
//go:embed opencode shared
var openCode embed.FS

// OpenCode is the plugin's one folder, each file by its name in it.
func OpenCode() map[string][]byte {
	files := map[string][]byte{}
	for _, name := range []string{"opencode/package.json", "opencode/tui.js", "shared/link.js"} {
		b, err := openCode.ReadFile(name)
		if err != nil {
			panic(err) // embedded above
		}
		files[path.Base(name)] = b
	}
	return files
}
