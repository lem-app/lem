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

// Command fakelem is a broken "new release" for the installer harness, set
// by -ldflags -X main.mode=: crash exits 1 at once; format rewrites
// state.json in schema `schema`, then exits 1 (the rollback floor refuses);
// shared sets the schema only, then exits 1 (the rollback goes through).
// Never part of a real release: test releases signed by test key A only.
package main

import (
	"encoding/json"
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
		dir := os.Getenv("XDG_STATE_HOME")
		if dir == "" || !filepath.IsAbs(dir) {
			dir = filepath.Join(os.Getenv("HOME"), ".local", "state")
		}
		p := filepath.Join(dir, "lem", "state.json")
		var b []byte
		switch mode {
		case "format":
			b = []byte("{\"schema\": " + schema + ", \"written_by\": \"fakelem\"}\n")
		case "shared":
			// Schema 2 with no share still loads.
			var f map[string]json.RawMessage
			if old, err := os.ReadFile(p); err == nil && json.Unmarshal(old, &f) == nil {
				f["schema"] = json.RawMessage(schema)
				b, _ = json.Marshal(f)
			}
		}
		if b != nil {
			if err := os.WriteFile(p+".tmp", b, 0o600); err == nil {
				_ = os.Rename(p+".tmp", p)
			}
		}
		os.Exit(1)
	}
	fmt.Fprintf(os.Stderr, "fakelem (%s): only `engine run`\n", mode)
	os.Exit(2)
}
