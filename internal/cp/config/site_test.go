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

package config_test

import (
	"testing"

	"github.com/lem-app/lem/internal/cp/config"
)

// The site check (ADR-0013 §7.1): app sharing may be on only when the
// resource frames are on another registrable domain than the dashboard.
// Every layout that is same-site, or that the check cannot place on a
// registrable domain, says false: a shared app would otherwise run
// same-site with the guest's dashboard session.
func TestCrossSite(t *testing.T) {
	for _, c := range []struct {
		origin, suffix string
		want           bool
	}{
		// The hosted service before and after the frame move.
		{"https://app.lem.gg", "u.lem.gg", false},
		{"https://app.lem.gg", "lemhost.app", true},
		{"https://app.lem.gg", "frames.lemhost.app", true},
		// The harness's two layouts (an unlisted TLD: its last label is
		// the public suffix, as browsers take it).
		{"https://app.lem.test", "u.lem.test", false},
		{"https://app.lem.test", "lemhost.test", true},
		// The suffix on the dashboard's own registrable domain, however deep.
		{"https://lem.example.org", "example.org.u.example.org", false},
		{"https://lem.example.org", "x.y.example.org", false},
		{"https://example.org", "u.example.org", false},
		// A port changes no site; upper case and a trailing dot neither.
		{"https://app.lem.gg:8443", "u.lem.gg", false},
		{"https://app.lem.gg:8443", "lemhost.app", true},
		{"https://app.lem.gg", "U.LEM.GG.", false},
		// Under a multi-label public suffix: co.uk, and a private-section
		// entry (github.io): each registrant is its own site.
		{"https://lem.example.co.uk", "u.example.co.uk", false},
		{"https://lem.example.co.uk", "frames.other.co.uk", true},
		{"https://alice.github.io", "u.alice.github.io", false},
		// Self-hosts the check cannot place: same-site, off.
		{"https://192.168.1.10", "lem.lan", false},
		{"https://192.168.1.10:8443", "frames.example.org", false},
		{"https://[2001:db8::1]", "frames.example.org", false},
		{"https://[::1]:8443", "frames.example.org", false},
		{"https://localhost", "u.lem.localhost", false},
		{"https://localhost:8443", "frames.example.org", false},
		{"https://lem.localhost", "u.lem.localhost", false},
		{"https://app.localhost", "frames.localhost", false},
		{"https://app.example.org", "frames.localhost", false},
		{"https://lem", "u.lem", false},
		{"https://lem", "frames.example.org", false},
		{"https://app.example.org", "lan", false},
		// A suffix or dashboard that is itself a public suffix.
		{"https://app.example.org", "co.uk", false},
		{"https://github.io", "frames.example.org", false},
		// Not an https origin at all.
		{"http://app.lem.gg", "lemhost.app", false},
		{"", "lemhost.app", false},
		{"https://app.lem.gg", "", false},
	} {
		if got := config.CrossSite(c.origin, c.suffix); got != c.want {
			t.Errorf("SECURE: CrossSite(%q, %q) = %v, want %v", c.origin, c.suffix, got, c.want)
		}
	}
}

// AppSharing needs both: sharing on, and frames cross-site.
func TestAppSharing(t *testing.T) {
	for _, c := range []struct {
		sharing bool
		suffix  string
		want    bool
	}{
		{true, "lemhost.app", true},
		{true, "u.lem.gg", false},
		{false, "lemhost.app", false},
		{false, "u.lem.gg", false},
	} {
		cfg := &config.Config{PublicOrigin: "https://app.lem.gg", OriginSuffix: c.suffix, Sharing: config.Sharing{Enabled: c.sharing}}
		if got := cfg.AppSharing(); got != c.want {
			t.Errorf("SECURE: sharing %v, suffix %q: AppSharing() = %v, want %v", c.sharing, c.suffix, got, c.want)
		}
	}
}
