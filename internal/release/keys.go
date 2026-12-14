// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package release

// The pinned key set. Which keys a binary trusts is
// decided when it is compiled, by the build tag lem_testkeys alone:
//
//   - without it (every release build): pinnedKeys in keys_production.go;
//   - with it (test builds for the installer harness, never released):
//     the test keys in keys_testkeys.go, and never the production key, so
//     `lem version --keys` of a test build cannot equal {K}.
//
// Nothing at run time (no flag, environment variable or file) adds a key,
// and the set is an array of string literals, which `go build -ldflags -X`
// cannot set (it sets string variables only; TestPinnedKeysAreNotAString
// keeps it that way). Go tests of the installer do not
// use either set: they build their own KeySet and pass it in.

// Pinned returns the key set compiled into this binary.
func Pinned() KeySet {
	ks, err := NewKeySet(pinnedKeys[:]...)
	if err != nil {
		panic("release: a pinned key does not parse: " + err.Error())
	}
	return ks
}

// TestKeysBuild reports whether this binary was built with the lem_testkeys
// tag. `lem version` says so loudly.
func TestKeysBuild() bool { return testKeysBuild }
