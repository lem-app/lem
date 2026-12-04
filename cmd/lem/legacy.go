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

package main

// This file keeps the pre-v0.1.4 spelling of `lem engine run`; delete it
// with internal/install/legacy.go after v0.2.
//
// A machine installed before v0.1.4 runs the engine as lem-agent.service,
// whose ExecStart is current/lem with the old command word. An update to
// v0.1.4 switches current before it retires that unit, so in between (and
// after a kill or a reboot there, until the installer runs again) the old
// unit starts this binary. Without the alias it would exit 2 on every
// start until its start limit, and a machine reachable only through Lem
// would stay offline.

import (
	"io"
	"log"
)

// legacyCommand is the pre-v0.1.4 command word of `lem engine run`. It is
// in neither the usage nor the help.
const legacyCommand = "agent"

// legacyEngineRun is the pre-v0.1.4 spelling: one line to the journal
// saying what started it and what finishes the move, then the engine.
func legacyEngineRun(stderr io.Writer) int {
	log.New(stderr, "lem: ", log.LstdFlags).Printf("lem %s run was started by the engine's unit from before v0.1.4 (Lem Engine was called the agent) and runs as lem engine run; "+
		"run the installer again (the curl ... | sh command that installed Lem) to finish the move to lem-engine.service", legacyCommand)
	return engineRun(stderr)
}
