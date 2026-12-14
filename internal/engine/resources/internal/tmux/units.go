// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package tmux

import "embed"

//go:embed units/lem-tmux.service units/lem-engine.service units/tmux.conf
var Units embed.FS
