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

//go:build !darwin

package main

import (
	"io"
	"os"

	"github.com/lem-app/lem/internal/install"
)

// The one seam between the platforms (ADR-0008 §4.2): everywhere but
// macOS, the installer drives systemd --user and reads /proc, as before.

// installOS is the installer's Layout.OS: "" is Linux.
const installOS = ""

func newSupervisor(r install.Runner, _ install.Layout) install.Systemd {
	return install.NewSystemd(r, os.Getuid())
}

func newHost() install.Host { return install.ProcHost{} }

// platformStatus: lem status adds nothing here (macOS adds its launchd
// lines).
func platformStatus(install.Layout) []string { return nil }

// selfBootout is nil: systemd needs nothing, the engine unit has
// RestartPreventExitStatus=3 (stopRevokedJob).
var selfBootout func(label string, stderr io.Writer) error

// darwinStartHint is macOS's only (afterEnrollHint has Linux's).
func darwinStartHint(install.Layout) (string, bool) { return "", false }
