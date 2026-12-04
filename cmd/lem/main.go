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

// Command lem is the Lem engine and its installer:
//
//	lem enroll [--cp https://lem.example] [--expect-issuer URL --expect-account EMAIL [--expect-tenant ID]]
//	lem engine run
//	lem status
//	lem install --from DIR [--cp ORIGIN ... | --no-enroll]   (ADR-0005 §6)
//	lem update [--from DIR | --version vX.Y.Z] | --rollback   (ADR-0005 §8)
//	lem uninstall [--purge-state]               (ADR-0005 §6.8)
//	lem version [--keys | --formats]
//
// Without --cp, an unenrolled machine is enrolled to the hosted service
// (enroll.DefaultCPOrigin, https://app.lem.gg); self-hosters pass --cp.
//
// State lives in $XDG_STATE_HOME/lem (default ~/.local/state/lem). The
// engine and the installer refuse to run as root.
package main

import (
	"fmt"
	"io"
	"log"
	"os"

	"github.com/lem-app/lem/internal/engine/display"
)

// version and commit are set at build time with
// -ldflags "-X main.version=V -X main.commit=SHA" (ADR-0005 §4.3).
var (
	version = "dev"
	commit  = "unknown"
)

const usage = `usage:
  lem enroll [--cp https://lem.example] [--expect-issuer URL --expect-account EMAIL [--expect-tenant ID]]
  lem engine run
  lem status
  lem install --from DIR [--cp ORIGIN [--ca-file F]] [--expect-issuer URL --expect-account EMAIL] [--enable-linger]
  lem install --from DIR --no-enroll [--enable-linger]
  (without --cp: the hosted service, https://app.lem.gg; a self-hosted control plane needs --cp)
  lem update [--from DIR | --version vX.Y.Z] [--check] [--accept-format-change] [--restart-terminals] | lem update --rollback
  lem uninstall [--yes] [--purge-state] [--disable-linger]
  lem version [--keys | --formats]
`

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

// run is main without the process: it returns the exit status.
func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	return runWith(productionDeps, args, stdin, stdout, stderr)
}

// engineRun is lem engine run.
func engineRun(stderr io.Writer) int {
	code := runEngine(stderr)
	if code == exitRevoked {
		stopRevokedJob(stderr) // launchd: no respawn every 30 s (F9)
	}
	return code
}

// runWith is run with the installer's dependencies injected (tests).
func runWith(newDeps depsFunc, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	switch args[0] {
	case "enroll":
		return runEnroll(args[1:], stdin, stdout, stderr)
	case "engine":
		if len(args) == 2 && args[1] == "run" {
			return engineRun(stderr)
		}
	case legacyCommand: // the pre-v0.1.4 unit's spelling (legacy.go; delete after v0.2)
		if len(args) == 2 && args[1] == "run" {
			return legacyEngineRun(stderr)
		}
	case "status":
		if len(args) == 1 {
			return runStatus(stdout, stderr)
		}
	case "install", "update", "uninstall":
		return runInstall(newDeps, args[0], args[1:], stdin, stdout, stderr)
	case "version":
		return runVersion(args[1:], stdout, stderr)
	case "help", "-h", "--help":
		fmt.Fprint(stdout, usage)
		return 0
	}
	fmt.Fprint(stderr, usage)
	return 2
}

// sayTo prints with every string and error argument sanitised: errors can
// echo control-plane text (member names, close reasons), and status.json
// is read back from disk.
func sayTo(w io.Writer, format string, args ...any) {
	_, _ = io.WriteString(w, display.Sprintf(format, args...))
}

// say is sayTo for the engine's logger.
func say(l *log.Logger, format string, args ...any) {
	l.Print(display.Sprintf(format, args...))
}
