// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package tmux

import "embed"

// Units holds the files the installer places (it installs nothing itself):
//
//   - units/lem-tmux.service -> ~/.config/systemd/user/ (@TMUX_BIN@ replaced)
//   - units/lem-engine.service -> ~/.config/systemd/user/ (@LEM_BIN@ replaced)
//   - units/tmux.conf -> $XDG_CONFIG_HOME/lem/tmux.conf (%E/lem/tmux.conf)
//
// The socket is %t/lem-tmux/tmux.sock, that is
// $XDG_RUNTIME_DIR/lem-tmux/tmux.sock (DefaultSocket).
//
//go:embed units/lem-tmux.service units/lem-engine.service units/tmux.conf
var Units embed.FS
