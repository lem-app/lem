// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build darwin

package resources

import "testing"

func TestDarwinHostNeverReportsLinger(t *testing.T) {
	c := hostCapabilities()
	if c.Provider != "host" || !c.Available || c.Has["host.linger"] {
		t.Fatalf("host capabilities on darwin: %+v", c)
	}
	t.Logf("hello.capabilities host on darwin: %+v (no host.linger)", c)
}
