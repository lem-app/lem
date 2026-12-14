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
