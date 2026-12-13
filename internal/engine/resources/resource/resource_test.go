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

package resource

import (
	"encoding/json"
	"net/netip"
	"regexp"
	"strings"
	"testing"
	"time"
)

var wireID = regexp.MustCompile(`^trm_[0-7][0-9A-HJKMNP-TV-Z]{25}$`)

func TestNewIDMatchesWireGrammar(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 1000; i++ {
		id := NewID(PrefixTerminal, time.Now())
		if !wireID.MatchString(id) || !ParseID(PrefixTerminal, id) || seen[id] {
			t.Fatalf("bad or repeated id %q", id)
		}
		seen[id] = true
	}
	far := NewID(PrefixTerminal, time.Date(10889, 1, 1, 0, 0, 0, 0, time.UTC))
	if !ParseID(PrefixTerminal, far) {
		t.Fatalf("max-time id %q", far)
	}
}

// ParseID accepts only "<prefix>_<26-char canonical ULID>".
func TestParseIDIsStrict(t *testing.T) {
	good := NewID(PrefixTerminal, time.Now())
	for _, bad := range []string{"trm_bad", good[:len(good)-1], good + "0", strings.ToLower(good), "app" + good[3:],
		"trm_8" + good[5:], "trm_" + strings.Repeat("U", 26), "trm-" + good[4:], ""} {
		if ParseID(PrefixTerminal, bad) {
			t.Errorf("accepted %q", bad)
		}
	}
}

// Labels of 65 bytes, with control characters, or with '#' are
// invalid_argument.
func TestInvalidLabelsRefused(t *testing.T) {
	for _, bad := range []string{"", strings.Repeat("a", 65), "a\x00b", "tab\there", "new\nline", "\x7f", "\u0085",
		"has#hash", "#", "bidi" + string(rune(0x202e)), "zw" + string(rune(0x200b)) + "sp", string(rune(0xfeff)) + "bom", "\xff\xfe"} {
		if err := ValidateLabel(bad); CodeOf(err) != ErrInvalidArgument {
			t.Errorf("label %q: %v", bad, err)
		}
	}
	for _, ok := range []string{"a", strings.Repeat("a", 64), "my dev server", "ünïcödé 日本", "emoji 😀"} {
		if err := ValidateLabel(ok); err != nil {
			t.Errorf("label %q: %v", ok, err)
		}
	}
}

// A new label must not be blank; a stored one may be (made before the rule).
func TestValidateNewLabelRefusesBlank(t *testing.T) {
	for _, blank := range []string{" ", "    ", " ", " 　 "} {
		if err := ValidateNewLabel(blank); CodeOf(err) != ErrInvalidArgument {
			t.Errorf("new label %q: %v", blank, err)
		}
		if err := ValidateLabel(blank); err != nil {
			t.Errorf("stored label %q: %v", blank, err)
		}
	}
	for _, ok := range []string{"a", " a ", "shell 2"} {
		if err := ValidateNewLabel(ok); err != nil {
			t.Errorf("new label %q: %v", ok, err)
		}
	}
	if err := ValidateNewLabel("a#"); CodeOf(err) != ErrInvalidArgument {
		t.Errorf("ValidateNewLabel skips ValidateLabel: %v", err)
	}
}

// ValidateUpstream accepts only exactly 127.0.0.1 or ::1, port 1..65535.
func TestValidateUpstream(t *testing.T) {
	for _, s := range []string{"10.0.0.1:80", "169.254.169.254:80", "0.0.0.0:80", "[::]:80", "127.0.0.2:80",
		"[::ffff:127.0.0.1]:80", "[::1%lo]:80", "127.0.0.1:0"} {
		ap := netip.MustParseAddrPort(s)
		if err := ValidateUpstream(Upstream{Kind: UpstreamLoopback, Addr: ap}); CodeOf(err) != ErrInvalidArgument {
			t.Errorf("%s: %v", s, err)
		}
	}
	for _, s := range []string{"127.0.0.1:1", "[::1]:65535"} {
		if err := ValidateUpstream(Upstream{Kind: UpstreamLoopback, Addr: netip.MustParseAddrPort(s)}); err != nil {
			t.Errorf("%s: %v", s, err)
		}
	}
	if err := ValidateUpstream(Upstream{Kind: "container", Addr: netip.MustParseAddrPort("127.0.0.1:80")}); err == nil {
		t.Error("container upstream accepted")
	}
}

func TestErrorWireDropsDetail(t *testing.T) {
	e := Errorf(ErrInternal, "fixed text", "secret stderr /home/x")
	b, _ := json.Marshal(e.Wire())
	if strings.Contains(string(b), "secret") {
		t.Fatalf("detail leaked: %s", b)
	}
	a, _ := json.Marshal(NotFound().Wire())
	c, _ := json.Marshal(NotFound().Wire())
	if string(a) != string(c) {
		t.Fatal("not_found is not one value")
	}
}

func TestHashRoundTrip(t *testing.T) {
	h := Hash{1, 2, 3}
	b, _ := json.Marshal(h)
	var g Hash
	if err := json.Unmarshal(b, &g); err != nil || g != h {
		t.Fatalf("%s %v", b, err)
	}
}
