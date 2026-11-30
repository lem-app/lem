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

//go:build darwin

package loopback

import "errors"

// systemTables: the darwin reader has not landed yet (ADR-0008 §6.6: the
// SECURE test is seen failing on the Mac first). There is no /proc, so the
// listener check fails, as it always has on darwin.
func systemTables() (Tables, bool, error) {
	return Tables{}, true, errors.New("pcblist_n reader not implemented")
}
