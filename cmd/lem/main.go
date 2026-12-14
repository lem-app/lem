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

import (
	"fmt"
	"io"
	"log"
	"os"

	"github.com/lem-app/lem/internal/engine/display"
)

// Set at build time with -ldflags -X.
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

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	return runWith(productionDeps, args, stdin, stdout, stderr)
}

func engineRun(stderr io.Writer) int {
	code := runEngine(stderr)
	if code == exitRevoked {
		stopRevokedJob(stderr) // else launchd respawns a revoked engine every 30 s
	}
	return code
}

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
	case legacyCommand:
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

// Sanitised: errors can echo control-plane text, and status.json is read back from disk.
func sayTo(w io.Writer, format string, args ...any) {
	_, _ = io.WriteString(w, display.Sprintf(format, args...))
}

func say(l *log.Logger, format string, args ...any) {
	l.Print(display.Sprintf(format, args...))
}
