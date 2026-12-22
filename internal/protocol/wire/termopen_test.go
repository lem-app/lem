// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import "testing"

// Where a browser would read an address another way than it looks, or mend one that is broken,
// the engine refuses it. What every check refuses is in open-ask.json.
func TestOpenAddressIsStricterThanABrowser(t *testing.T) {
	for _, s := range []string{`https://bank.example\@evil.example/`, `https:\\evil.example/`, "https:evil.example", "https:/evil.example",
		"https:///evil.example", "https://?a", "https://#a", "https://@evil.example/", " https://a.example/", "https://a.example/ ",
		"https://a.example/a b", "https://a.example/\xff"} {
		if OpenAddress(s) {
			t.Errorf("taken: %q", s)
		}
	}
}
