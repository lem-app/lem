// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth

import "regexp"

// '%' is excluded so no encoded form survives (the query was already decoded
// once); '\' is excluded too.
var returnToRE = regexp.MustCompile(`^/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@][A-Za-z0-9\-._~!$&'()*+,;=:@/?]*)?$`)

func SafeReturnTo(s string) string {
	if len(s) > 512 || !returnToRE.MatchString(s) {
		return "/"
	}
	return s
}
