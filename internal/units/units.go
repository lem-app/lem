// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package units holds the service templates a release ships. The release tooling copies this
// directory into each tarball, and the installer renders the copies it finds there, never these:
// what a machine runs is what its release carries.
package units

import "embed"

//go:embed lem-tmux.service lem-engine.service tmux.conf
var FS embed.FS
