// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

// A pre-v0.1.4 lem-agent.service can still start this binary with the old word, between an
// update switching current and retiring that unit; without the alias it would exit 2 until its
// start limit and leave the machine offline.

import (
	"io"
	"log"
)

const legacyCommand = "agent"

func legacyEngineRun(stderr io.Writer) int {
	log.New(stderr, "lem: ", log.LstdFlags).Printf("lem %s run was started by the engine's unit from before v0.1.4 (Lem Engine was called the agent) and runs as lem engine run; "+
		"run the installer again (the curl ... | sh command that installed Lem) to finish the move to lem-engine.service", legacyCommand)
	return engineRun(stderr)
}
