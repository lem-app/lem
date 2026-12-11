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

	"github.com/lem-app/lem/internal/cp/store"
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

// printSchema handles `lem-control schema`: it reports whether args asked
// for it, and if so prints the newest database migration this binary holds,
// a number alone. It reads no configuration and opens no database, so a
// deploy script runs it in a container with nothing mounted and no network
// to learn, before switching to an image, whether that image would migrate
// the database (deploy/bin/lem-deploy.sh).
func printSchema(args []string, w io.Writer) bool {
	if len(args) != 1 || args[0] != "schema" {
		return false
	}
	fmt.Fprintf(w, "%d\n", store.Latest())
	return true
}
