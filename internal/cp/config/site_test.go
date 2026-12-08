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
	"strings"
	"testing"

	"golang.org/x/net/publicsuffix"

	"github.com/lem-app/lem/internal/cp/config"
)

// The private-section entries these tests stand on: real entries of the
// list embedded in golang.org/x/net/publicsuffix, standing in for a listed
// lemhost.app (ADR-0013 Q4). If a dependency bump moves one, the tests
// below would prove nothing, so this fails first.
var privateEntries = []string{"github.io", "netlify.app"}

func TestPrivateEntriesAreListed(t *testing.T) {
	for _, e := range privateEntries {
		if ps, icann := publicsuffix.PublicSuffix(e); ps != e || icann {
			t.Fatalf("%s: PublicSuffix = %q, icann %v; want itself, private section", e, ps, icann)
		}
	}
	if ps, icann := publicsuffix.PublicSuffix("co.uk"); ps != "co.uk" || !icann {
		t.Fatalf("co.uk: PublicSuffix = %q, icann %v; want itself, ICANN section", ps, icann)
	}
}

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
		// A suffix that is itself a private-section entry, as a listed
		// lemhost.app would be: every label is its own site, so the frames
		// are cross-site (the site is a label host's, not the suffix's).
		{"https://app.lem.gg", "github.io", true},
		{"https://app.lem.gg", "netlify.app", true},
		// ... but a dashboard under that entry is cross-site only by the
		// private section: a browser without the entry joins them.
		{"https://lem.github.io", "github.io", false},
		{"https://lem.netlify.app", "netlify.app", false},
		// Two registrants of one private-section entry (a dynamic-DNS
		// provider's, say): split by the whole list, joined by the ICANN
		// section, so same-site (ADR-0013 §7.1: a browser with an older
		// list, or after the entry is dropped, sees them same-site).
		{"https://lem-alice.github.io", "frames-alice.github.io", false},
		{"https://lem-alice.netlify.app", "frames-alice.netlify.app", false},
		// A suffix or dashboard that is itself an ICANN public suffix, or
		// a dashboard that is a private one.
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
		{true, "github.io", true}, // a listed suffix keeps it on
		{false, "lemhost.app", false},
		{false, "u.lem.gg", false},
	} {
		cfg := &config.Config{PublicOrigin: "https://app.lem.gg", OriginSuffix: c.suffix, Sharing: config.Sharing{Enabled: c.sharing}}
		if got := cfg.AppSharing(); got != c.want {
			t.Errorf("SECURE: sharing %v, suffix %q: AppSharing() = %v, want %v", c.sharing, c.suffix, got, c.want)
		}
	}
	// The hub reads it through a config that may be nil (tests, a hub
	// built without one): off, never a panic.
	if (*config.Config)(nil).AppSharing() {
		t.Error("SECURE: a nil config shares apps")
	}
}

// OT-19 (ADR-0014 §11): own tabs need both, the switch on and frames
// cross-site with the dashboard; a same-site deployment is off whatever
// the switch says.
func TestOwnTabsSiteCheck(t *testing.T) {
	for _, c := range []struct {
		on     bool
		suffix string
		want   bool
	}{
		{true, "lemhost.app", true},
		{true, "u.lem.gg", false},
		{true, "github.io", true},
		{false, "lemhost.app", false},
		{false, "u.lem.gg", false},
	} {
		cfg := &config.Config{PublicOrigin: "https://app.lem.gg", OriginSuffix: c.suffix, OwnTabsEnabled: c.on}
		if got := cfg.OwnTabs(); got != c.want {
			t.Errorf("SECURE: OT-19: switch %v, suffix %q: OwnTabs() = %v, want %v", c.on, c.suffix, got, c.want)
		}
	}
	if (*config.Config)(nil).OwnTabs() {
		t.Error("SECURE: OT-19: a nil config has own tabs")
	}
}

// ADR-0003 §8.4, ADR-0013 Q4: an origin suffix that is itself a
// private-section entry is refused unless the operator says it is their own
// listing (origin_suffix_owned, or LEM_ORIGIN_SUFFIX_OWNED): on a
// platform's entry anyone may register a label's name. Said so, it neither
// stops the control plane from starting nor turns app sharing off. One of
// the ICANN section (co.uk, com.au) is refused either way.
func TestListedSuffix(t *testing.T) {
	plans := `"plans": {"free": {"shares": 25}}, "abuse_contact": "abuse@example.test", "sharing": {"enabled": true}, "signup"`
	file := strings.Replace(strings.Replace(goodFile, `"signup"`, plans, 1), `"https://app.example.org"`, `"https://app.lem.gg"`, 1)
	owned := strings.Replace(file, `"signup"`, `"origin_suffix_owned": true, "signup"`, 1)
	ownedEnv := map[string]string{config.EnvOriginSuffixOwned: "true"}
	with := func(file, suffix string, env map[string]string) (*config.Config, error) {
		return withFile(env, strings.Replace(file, `"u.example.org"`, `"`+suffix+`"`, 1))
	}
	for _, e := range privateEntries {
		if _, err := with(file, e, nil); err == nil || !strings.Contains(err.Error(), "origin_suffix_owned") {
			t.Fatalf("SECURE: suffix %s (a platform's entry) accepted without origin_suffix_owned: %v", e, err)
		}
		for name, c := range map[string]struct {
			file string
			env  map[string]string
		}{"file": {owned, nil}, "env": {file, ownedEnv}} {
			cfg, err := with(c.file, e, c.env)
			if err != nil {
				t.Fatalf("suffix %s, owned (%s): %v", e, name, err)
			}
			if !cfg.AppSharing() {
				t.Fatalf("SECURE: suffix %s, owned (%s): a listed suffix turned app sharing off", e, name)
			}
		}
	}
	for _, e := range []string{"co.uk", "com.au"} {
		if _, err := with(owned, e, nil); err == nil || !strings.Contains(err.Error(), "public suffix") {
			t.Fatalf("SECURE: suffix %s (ICANN section) accepted with origin_suffix_owned: %v", e, err)
		}
	}
	// The flag changes nothing for a suffix that is not on the list.
	if cfg, err := with(owned, "lemhost.app", nil); err != nil || !cfg.AppSharing() {
		t.Fatalf("an unlisted suffix with origin_suffix_owned: %v", err)
	}
}
