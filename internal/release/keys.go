// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package release

// Decided at compile time by the lem_testkeys tag alone; nothing at run time adds a key. An
// array of literals, which -ldflags -X cannot set.

func Pinned() KeySet {
	ks, err := NewKeySet(pinnedKeys[:]...)
	if err != nil {
		panic("release: a pinned key does not parse: " + err.Error())
	}
	return ks
}

func TestKeysBuild() bool { return testKeysBuild }
