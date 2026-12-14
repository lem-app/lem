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
