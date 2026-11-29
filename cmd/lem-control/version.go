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
)

// version and commit are set by the release build with
// -ldflags "-X main.version=V -X main.commit=SHA" (ADR-0005 §4.3).
var (
	version = "dev"
	commit  = "unknown"
)

// printVersion handles `lem-control version` (ADR-0005 §4.2): it reports
// whether args asked for it, and if so prints the version and commit.
func printVersion(args []string, w io.Writer) bool {
	if len(args) != 1 || args[0] != "version" {
		return false
	}
	fmt.Fprintf(w, "lem-control %s (commit %s)\n", version, commit)
	return true
}
