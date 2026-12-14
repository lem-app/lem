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

//go:build darwin

package resources

import "testing"

func TestDarwinHostNeverReportsLinger(t *testing.T) {
	t.Parallel()
	c := hostCapabilities()
	if c.Provider != "host" || !c.Available || c.Has["host.linger"] {
		t.Fatalf("host capabilities on darwin: %+v", c)
	}
	t.Logf("hello.capabilities host on darwin: %+v (no host.linger)", c)
}
