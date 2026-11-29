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
	"testing"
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
