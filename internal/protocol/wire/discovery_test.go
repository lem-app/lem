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

package wire

import (
	"strings"
	"testing"
)

func TestAppDiscoveryRoundTrip(t *testing.T) {
	uid := uint32(1001)
	d := AppDiscovery{V: 1, Listeners: []DiscoveredListener{
		{Port: 5173, Addr: "::1", Process: "node", Title: `<script>alert(1)</script> & "x"`},
		{Port: 11434, Addr: "127.0.0.1", Foreign: true, UID: &uid, User: "ollama"},
	}}
	b, err := EncodeAppDiscovery(d)
	if err != nil {
		t.Fatal(err)
	}
	// Markup is carried as the same plain characters, not escaped or
	// interpreted: the dashboard renders it as text.
	if !strings.Contains(string(b), `"title":"<script>alert(1)</script> & \"x\""`) {
		t.Fatalf("encoded %s", b)
	}
	got, err := DecodeAppDiscovery(b)
	if err != nil || got.Listeners[0].Title != d.Listeners[0].Title || *got.Listeners[1].UID != uid {
		t.Fatalf("%+v %v", got, err)
	}
	empty, err := EncodeAppDiscovery(AppDiscovery{V: 1})
	if err != nil || string(empty) != `{"v":1,"listeners":[],"truncated":false}` {
		t.Fatalf("%s %v", empty, err)
	}
}

// The contract refuses what the engine must never send: a title with a
// control or bidi character, one over 120 bytes, a process name that is
// not printable ASCII, an address other than the two loopbacks, an
// unknown member, more than 200 listeners.
func TestAppDiscoveryContract(t *testing.T) {
	ok := `{"port":1,"addr":"127.0.0.1","foreign":false}`
	for name, l := range map[string]string{
		"control in title": `{"port":1,"addr":"127.0.0.1","foreign":false,"title":"a\u0007b"}`,
		"bidi in title":    `{"port":1,"addr":"127.0.0.1","foreign":false,"title":"a\u202eb"}`,
		"long title":       `{"port":1,"addr":"127.0.0.1","foreign":false,"title":"` + strings.Repeat("x", 121) + `"}`,
		"process path":     `{"port":1,"addr":"127.0.0.1","foreign":false,"process":"café"}`,
		"addr":             `{"port":1,"addr":"10.0.0.1","foreign":false}`,
		"extra":            `{"port":1,"addr":"127.0.0.1","foreign":false,"cmdline":"x"}`,
		"port 0":           `{"port":0,"addr":"127.0.0.1","foreign":false}`,
	} {
		if _, err := DecodeAppDiscovery([]byte(`{"v":1,"listeners":[` + l + `],"truncated":false}`)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	many := strings.TrimSuffix(strings.Repeat(ok+",", MaxDiscovered+1), ",")
	if _, err := DecodeAppDiscovery([]byte(`{"v":1,"listeners":[` + many + `],"truncated":true}`)); err == nil {
		t.Error("201 listeners accepted")
	}
	if _, err := DecodeAppDiscovery([]byte(`{"v":1,"listeners":[` + ok + `],"truncated":false}`)); err != nil {
		t.Error(err)
	}
}

// Over the byte cap, titles are dropped from the last listener back until
// the answer fits; the listing itself is never cut for them.
func TestAppDiscoveryDropsTitlesToFit(t *testing.T) {
	// The worst case: every character escaped in JSON (\"), so 80
	// characters take 160 bytes, and the longest process names.
	title := strings.Repeat(`"`, TitleRunesForTest)
	var ls []DiscoveredListener
	for p := 1; p <= MaxDiscovered; p++ {
		ls = append(ls, DiscoveredListener{Port: 60000 + p, Addr: "127.0.0.1", Process: strings.Repeat(`"`, 64), Title: title})
	}
	b, err := EncodeAppDiscovery(AppDiscovery{V: 1, Listeners: ls})
	if err != nil {
		t.Fatal(err)
	}
	if len(b) > MaxDiscoveryBytes {
		t.Fatalf("%d bytes", len(b))
	}
	d, err := DecodeAppDiscovery(b)
	if err != nil || len(d.Listeners) != MaxDiscovered || d.Listeners[0].Title != title {
		t.Fatalf("%d listeners, first title %q, %v", len(d.Listeners), d.Listeners[0].Title, err)
	}
	if d.Listeners[MaxDiscovered-1].Title != "" {
		t.Fatal("no title was dropped: the test no longer reaches the cap")
	}
	if ls[MaxDiscovered-1].Title != title {
		t.Fatal("the caller's slice was changed")
	}
}

// TitleRunesForTest is loopback.TitleMaxRunes (not imported here).
const TitleRunesForTest = 80
