// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !darwin

package main

import (
	"io"
	"os"

	"github.com/lem-app/lem/internal/install"
)

// The one seam between the platforms: everywhere but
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
