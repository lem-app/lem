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

package auth

import "regexp"

// returnToRE is a path starting with exactly one '/', made only of
// unreserved, sub-delim and path characters. '%' is not among them, so no
// encoded form survives (one round of decoding already happened when the
// query was parsed), and neither is '\'.
var returnToRE = regexp.MustCompile(`^/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@][A-Za-z0-9\-._~!$&'()*+,;=:@/?]*)?$`)

// SafeReturnTo returns s if it is a safe local redirect target (ADR-0002
// §4, N-31), otherwise "/".
func SafeReturnTo(s string) string {
	if len(s) > 512 || !returnToRE.MatchString(s) {
		return "/"
	}
	return s
}
