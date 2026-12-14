// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !darwin

package resources

import (
	"os"
	"os/user"
)

// lingerEnabled reports systemd-logind's linger for the engine's user.
func lingerEnabled() bool {
	if u, err := user.Current(); err == nil {
		if _, err := os.Stat("/var/lib/systemd/linger/" + u.Username); err == nil {
			return true
		}
	}
	return false
}
