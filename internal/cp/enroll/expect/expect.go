// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package expect is the non-interactive enrollment rule:
// --expect-issuer and --expect-account against the approver the control
// plane reports. It has no dependencies, so the engine can import it
// without the control plane's.
package expect

import "strings"

// Approver is what the exchange reported.
type Approver struct {
	Issuer        string
	Email         string
	EmailVerified bool
}

// Matches reports whether the approver satisfies both expectations: the
// issuer equal exactly, and a verified email equal case-insensitively
// (ASCII folding). Both expectations are required; an unverified email
// never matches.
func Matches(a Approver, expectIssuer, expectAccount string) bool {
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
