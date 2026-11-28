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

package wire

import (
	"errors"
	"strings"
)

// UserCodeAlphabet is RFC 8628 §6.1's consonants (ADR-0002 §6).
const UserCodeAlphabet = "BCDFGHJKLMNPQRSTVWXZ"

// ErrUserCode is returned for input that is not a user code.
var ErrUserCode = errors.New("wire: not a user code")

// NormalizeUserCode turns what a person typed into the wire form: A-Z
// upper-cased (ASCII only), ASCII dashes and spaces removed, then exactly
// eight characters of UserCodeAlphabet.
func NormalizeUserCode(input string) (string, error) {
	var b strings.Builder
	for i := 0; i < len(input); i++ {
		c := input[i]
		switch {
		case c == '-' || c == ' ':
			continue
		case c >= 'a' && c <= 'z':
			c -= 'a' - 'A'
		}
		if !strings.ContainsRune(UserCodeAlphabet, rune(c)) || c >= 0x80 {
			return "", ErrUserCode
		}
		b.WriteByte(c)
	}
	if b.Len() != 8 {
		return "", ErrUserCode
	}
	return b.String(), nil
}

// FormatUserCode shows a normalised code as XXXX-XXXX.
func FormatUserCode(code string) string {
	if len(code) != 8 {
		return code
	}
	return code[:4] + "-" + code[4:]
}
