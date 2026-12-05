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

package adminweb

import (
	"testing"
	"time"
)

func TestBehind(t *testing.T) {
	for _, c := range []struct {
		engine, latest string
		want           bool
	}{
		{"lem-0.1.3", "v0.1.4", true},
		{"lem-0.1.4", "v0.1.4", false},
		{"lem-0.2.0", "v0.1.4", false},
		{"lem-0.1.4-rc.1", "v0.1.4", true},
		{"v0.1.10", "v0.1.9", false},
		{"lem-0.1.3", "", false},
		{"", "v0.1.4", false},
		{"dev", "v0.1.4", false},
		{"lem-01.1.3", "v0.1.4", false},
	} {
		if got := behind(c.engine, c.latest); got != c.want {
			t.Errorf("behind(%q, %q) = %v", c.engine, c.latest, got)
		}
	}
}

func TestNetwork(t *testing.T) {
	for in, want := range map[string]string{
		"198.51.100.7":        "198.51.100.0/24",
		"198.51.100.0/24":     "198.51.100.0/24",
		"2001:db8:1:2::5":     "2001:db8:1::/48",
		"::ffff:198.51.100.7": "198.51.100.0/24",
		"":                    "",
		"not an address":      "",
		"2001:db8:1:2::/64":   "2001:db8:1::/48",
	} {
		if got := network(in); got != want {
			t.Errorf("network(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestProjection(t *testing.T) {
	if p := projection(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC), 100); p != nil {
		t.Errorf("first day: %d", *p)
	}
	// 10 of 31 days: x3.1.
	if p := projection(time.Date(2026, 12, 11, 0, 0, 0, 0, time.UTC), 1000); p == nil || *p != 3100 {
		t.Errorf("projection %v", p)
	}
}

// SECURE: a reporter's words are shown with every character the wire's
// display-text rule refuses replaced, newlines and tabs kept: nothing
// invisible, reordering or line-breaking can disguise them.
func TestPrintable(t *testing.T) {
	in := "a\u200bb\u200cc\u200dd\u2060e\u2064f\ufeffg\u00adh\U000E0041i\u2028j\u2029k\u202el\u2066m\u001bn\u007fo\u0085p\ufdd0q\n\tr\xffs"
	want := "a\ufffdb\ufffdc\ufffdd\ufffde\ufffdf\ufffdg\ufffdh\ufffdi\ufffdj\ufffdk\ufffdl\ufffdm\ufffdn\ufffdo\ufffdp\ufffdq\n\tr\ufffds"
	if got := printable(in); got != want {
		t.Errorf("SECURE: printable\n got %+q\nwant %+q", got, want)
	}
	if got := printable("plain words, é and 日本"); got != "plain words, é and 日本" {
		t.Errorf("printable changed plain text: %q", got)
	}
}

// SECURE: a copyable command never carries an argument a shell could
// read as code: such an argument means no command at all; every other
// argument is single-quoted.
func TestCommand(t *testing.T) {
	if got, want := Command("disallow", "idp", "https://idp.lem.test", "alice@x.test"),
		CommandPrefix+" disallow 'idp' 'https://idp.lem.test' 'alice@x.test'"; got != want {
		t.Errorf("got %q, want %q", got, want)
	}
	for _, a := range []string{"a\nb", "a b", "a;b", "$(touch /tmp/p)", "`id`", "a'b", `a"b`, "a|b", "a&b", "a>b", `a\b`,
		"a*", "~root", "a\tb", "", "é", "a\x00b", "#x", "!x", "{a,b}"} {
		if got := Command("disallow", "idp", "https://idp.lem.test", a); got != "" {
			t.Errorf("SECURE: subject %q gave a command: %q", a, got)
		}
		if got := Command("disallow", "idp", a, "alice"); got != "" {
			t.Errorf("SECURE: issuer %q gave a command: %q", a, got)
		}
	}
}
