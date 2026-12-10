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
	"bytes"
	"strconv"
	"testing"

	"github.com/lem-app/lem/internal/cp/store"
)

func TestVersion(t *testing.T) {
	var b bytes.Buffer
	if !printVersion([]string{"version"}, &b) || b.String() != "lem-control dev (commit unknown)\n" {
		t.Fatalf("version: %q", b.String())
	}
	for _, args := range [][]string{nil, {"serve"}, {"version", "x"}} {
		if printVersion(args, &b) {
			t.Errorf("%q taken for version", args)
		}
	}
}

// `lem-control schema` prints the newest migration alone, which the deploy
// scripts compare as a number (deploy/bin/lem-deploy.sh).
func TestSchema(t *testing.T) {
	var b bytes.Buffer
	if !printSchema([]string{"schema"}, &b) || b.String() != strconv.Itoa(store.Latest())+"\n" {
		t.Fatalf("schema: %q", b.String())
	}
	if store.Latest() < 18 {
		t.Fatalf("store.Latest() = %d: not the newest migration", store.Latest())
	}
	for _, args := range [][]string{nil, {"version"}, {"schema", "x"}} {
		if printSchema(args, &b) {
			t.Errorf("%q taken for schema", args)
		}
	}
}
