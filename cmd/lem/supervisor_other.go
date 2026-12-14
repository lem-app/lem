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

const installOS = ""

func newSupervisor(r install.Runner, _ install.Layout) install.Systemd {
	return install.NewSystemd(r, os.Getuid())
}

func newHost() install.Host { return install.ProcHost{} }

func platformStatus(install.Layout) []string { return nil }

// nil: the systemd unit has RestartPreventExitStatus=3.
var selfBootout func(label string, stderr io.Writer) error

func darwinStartHint(install.Layout) (string, bool) { return "", false }
