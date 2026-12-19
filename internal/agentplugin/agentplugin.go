// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package agentplugin holds what a coding agent is given so that it tells Lem's engine of its
// session.
package agentplugin

import "embed"

// Claude is a plugin marketplace for Claude Code, a directory tree below "claude": the
// marketplace "lem" with the one plugin "lem-agent".
//
//go:embed all:claude
var Claude embed.FS
