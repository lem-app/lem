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

// Command lem is the Lem host agent. The alpha has three commands:
//
//	lem enroll --cp https://lem.example [--expect-issuer URL --expect-account EMAIL [--expect-tenant ID]]
//	lem agent run
//	lem status
//
// State lives in $XDG_STATE_HOME/lem (default ~/.local/state/lem). The
// agent refuses to run as root.
package main

import (
	"fmt"
	"io"
	"log"
	"os"

	"github.com/lem-app/lem/internal/agent/display"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

const usage = `usage:
  lem enroll --cp https://lem.example [--expect-issuer URL --expect-account EMAIL [--expect-tenant ID]]
  lem agent run
  lem status
  lem version
`

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

// run is main without the process: it returns the exit status.
func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	switch args[0] {
	case "enroll":
		return runEnroll(args[1:], stdin, stdout, stderr)
	case "agent":
		if len(args) == 2 && args[1] == "run" {
			return runAgent(stderr)
		}
	case "status":
		if len(args) == 1 {
			return runStatus(stdout, stderr)
		}
	case "version":
		fmt.Fprintf(stdout, "lem %s\n", version)
		return 0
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

// say is sayTo for the agent's logger.
func say(l *log.Logger, format string, args ...any) {
	l.Print(display.Sprintf(format, args...))
}
