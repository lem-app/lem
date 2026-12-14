// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth

import "regexp"

// returnToRE is a path starting with exactly one '/', made only of
// unreserved, sub-delim and path characters. '%' is not among them, so no
// encoded form survives (one round of decoding already happened when the
// query was parsed), and neither is '\'.
var returnToRE = regexp.MustCompile(`^/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@][A-Za-z0-9\-._~!$&'()*+,;=:@/?]*)?$`)

// SafeReturnTo returns s if it is a safe local redirect target, otherwise
// "/".
func SafeReturnTo(s string) string {
	if len(s) > 512 || !returnToRE.MatchString(s) {
		return "/"
	}
	return s
}
