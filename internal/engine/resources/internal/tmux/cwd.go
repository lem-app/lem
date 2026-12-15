// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package tmux

import (
	"strings"
	"unicode"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
)

// tmux format-expands -c and -s, so "#(...)" executes, and a trailing ';' separates commands.
func unsafeForTmux(s string) bool {
	if strings.ContainsAny(s, "#;") {
		return true
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

// tmux receives the resolved string, never the input.
func ResolveCwd(in string, uid uint32, home string) (string, error) {
	return hostuser.ResolveCwd(in, uid, home, unsafeForTmux)
}

type Account = hostuser.Account

// tmux checks its default socket directory, never a -S path.
func checkSocketDir(sock string, uid int) error {
	return hostuser.CheckSocketDir("tmux socket", sock, uid, 0o022)
}
