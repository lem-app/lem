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

package enroll

import "strings"

// Approver is what the exchange reported about who approved.
type Approver struct {
	Issuer        string
	Email         string
	EmailVerified bool
}

// MatchFunc is the non-interactive enrollment rule (ADR-0002 §6):
// whether the approver satisfies --expect-issuer and --expect-account.
type MatchFunc func(a Approver, expectIssuer, expectAccount string) bool

// LocalMatch is a temporary copy of the documented rule.
//
// INTERIM (integration): the rule lives in internal/cp/enroll/expect
// (Matches) on the unmerged branch feat/control-core. Integration replaces
// LocalMatch with that function; the behaviour, and this package's tests
// of it, are the same: the issuer equal exactly, a verified email equal
// case-insensitively with ASCII folding, both expectations required, and
// an unverified email never matching.
func LocalMatch(a Approver, expectIssuer, expectAccount string) bool {
	if expectIssuer == "" || expectAccount == "" {
		return false
	}
	return a.Issuer == expectIssuer && a.EmailVerified && asciiEqualFold(a.Email, expectAccount)
}

func asciiEqualFold(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := 0; i < len(a); i++ {
		if lower(a[i]) != lower(b[i]) {
			return false
		}
	}
	return a != "" && !strings.ContainsAny(a, " \t\r\n")
}

func lower(c byte) byte {
	if 'A' <= c && c <= 'Z' {
		return c + 'a' - 'A'
	}
	return c
}
