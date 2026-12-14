// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// No dependencies, so the engine can import it without the control plane's.
package expect

import "strings"

type Approver struct {
	Issuer        string
	Email         string
	EmailVerified bool
}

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
