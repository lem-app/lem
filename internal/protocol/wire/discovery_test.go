// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

// The list rides in a reply of one size: titles go first, from the end, and only past them
// listeners, the list then saying it is not all.
func TestAppDiscoveryDropsTitlesToFit(t *testing.T) {
	// A machine of ordinary names: every listener stays, some titles go.
	title := strings.Repeat("t", TitleRunesForTest)
	var ls []DiscoveredListener
	for p := 1; p <= MaxDiscovered; p++ {
		ls = append(ls, DiscoveredListener{Port: 60000 + p, Addr: "127.0.0.1", Process: "node", Title: title})
	}
	b, err := EncodeAppDiscovery(AppDiscovery{V: 1, Listeners: ls})
	if err != nil {
		t.Fatal(err)
	}
	d, err := DecodeAppDiscovery(b)
	if err != nil || len(b) > MaxDiscoveryBytes || len(d.Listeners) != MaxDiscovered || d.Truncated || d.Listeners[0].Title != title {
		t.Fatalf("%d bytes, %d listeners, %v", len(b), len(d.Listeners), err)
	}
	if d.Listeners[MaxDiscovered-1].Title != "" {
		t.Fatal("no title was dropped: the test no longer reaches the cap")
	}
	if ls[MaxDiscovered-1].Title != title {
		t.Fatal("the caller's slice was changed")
	}
	// The worst case: every character escaped in JSON (\"), and the longest process names.
	worst := strings.Repeat(`"`, TitleRunesForTest)
	ls = nil
	for p := 1; p <= MaxDiscovered; p++ {
		ls = append(ls, DiscoveredListener{Port: 60000 + p, Addr: "127.0.0.1", Process: strings.Repeat(`"`, 64), Title: worst})
	}
	if b, err = EncodeAppDiscovery(AppDiscovery{V: 1, Listeners: ls}); err != nil {
		t.Fatal(err)
	}
	d, err = DecodeAppDiscovery(b)
	if err != nil || len(b) > MaxDiscoveryBytes || !d.Truncated || len(d.Listeners) == 0 || d.Listeners[0].Port != 60001 {
		t.Fatalf("%d bytes, %d listeners, truncated %v, %v", len(b), len(d.Listeners), d.Truncated, err)
	}
	for _, l := range d.Listeners {
		if l.Title != "" {
			t.Fatal("a listener went while a title stayed")
		}
	}
}

// TitleRunesForTest is loopback.TitleMaxRunes (not imported here).
const TitleRunesForTest = 80
