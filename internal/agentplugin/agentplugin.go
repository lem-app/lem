// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package agentplugin holds the plugins that coding agents load to show a session in Lem, as
// they are put on a machine.
package agentplugin

import "embed"

// Claude is Claude Code's, under claude/: a marketplace folder with one plugin in it.
//
//go:embed all:claude
var Claude embed.FS
