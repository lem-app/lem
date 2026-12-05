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

// Command fakelem is a broken "new release" for the installer harness
// (docker/installer-test.Dockerfile): it is packed as `lem` into signed
// TEST releases that an installed, real lem updates to, and it runs only as
// the restarted lem-engine.service (ADR-0005 §8.1: the old binary does the
// whole update). Its mode is set at build time (-ldflags -X main.mode=...):
//
//	crash   `lem engine run` exits 1 at once (I-11: the update rolls back)
//	format  `lem engine run` rewrites state.json in schema `schema` (set
//	        at build time too: the format its manifest declares), as a
//	        migrating release would, then exits 1 (I-10: the rollback floor
//	        refuses)
//
// It is never part of a real release: the harness builds it into test
// releases signed by test key A only.
package main

import (
	"fmt"
	"os"
	"path/filepath"
)

var (
	mode   = "crash"
	schema = "2"
)

func main() {
	if len(os.Args) == 3 && os.Args[1] == "engine" && os.Args[2] == "run" {
		fmt.Fprintf(os.Stderr, "fakelem (%s): failing on purpose\n", mode)
		if mode == "format" {
			dir := os.Getenv("XDG_STATE_HOME")
			if dir == "" || !filepath.IsAbs(dir) {
				dir = filepath.Join(os.Getenv("HOME"), ".local", "state")
			}
			p := filepath.Join(dir, "lem", "state.json")
			if err := os.WriteFile(p+".tmp", []byte("{\"schema\": "+schema+", \"written_by\": \"fakelem\"}\n"), 0o600); err == nil {
				_ = os.Rename(p+".tmp", p)
			}
		}
		os.Exit(1)
	}
	fmt.Fprintf(os.Stderr, "fakelem (%s): only `engine run`\n", mode)
	os.Exit(2)
}
