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

package release

// The pinned key set (ADR-0005 §5.1, R-11). Which keys a binary trusts is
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
