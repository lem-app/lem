// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build !darwin

package main

import (
	"io"
	"os"

	"github.com/lem-app/lem/internal/install"
)

const installOS = ""

func newSupervisor(r install.Runner, _ install.Layout) install.Systemd {
	return install.NewSystemd(r, os.Getuid())
}

func newHost() install.Host { return install.ProcHost{} }

func platformStatus(install.Layout) []string { return nil }

// nil: the systemd unit has RestartPreventExitStatus=3.
var selfBootout func(label string, stderr io.Writer) error

func darwinStartHint(install.Layout) (string, bool) { return "", false }
