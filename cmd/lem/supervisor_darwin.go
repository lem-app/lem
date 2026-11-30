// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

//go:build darwin

package main

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/lem-app/lem/internal/install"
)

// The one seam between the platforms (ADR-0008 §4.2): on macOS the
// installer drives launchd (LaunchAgents in gui/<uid>) and reads the host
// through getfsstat and sysctl.

// installOS is the installer's Layout.OS.
const installOS = "darwin"

func newSupervisor(r install.Runner, l install.Layout) install.Systemd {
	return install.NewLaunchd(r, os.Getuid(), l.UnitDir(), install.RealClock{})
}

func newHost() install.Host { return install.DarwinHost{} }

// darwinStartHint is how to start the agent of a machine lem install set up,
// after lem enroll.
func darwinStartHint(l install.Layout) (string, bool) {
	p := filepath.Join(l.UnitDir(), "gg.lem.agent.plist")
	if fi, err := os.Stat(p); err != nil || !fi.Mode().IsRegular() {
		return "", false
	}
	return fmt.Sprintf("Start the agent: launchctl bootstrap gui/%d %s", os.Getuid(), p), true
}
