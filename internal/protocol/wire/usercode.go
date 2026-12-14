// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"errors"
	"strings"
)

// RFC 8628's consonants.
const UserCodeAlphabet = "BCDFGHJKLMNPQRSTVWXZ"

var ErrUserCode = errors.New("wire: not a user code")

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

func FormatUserCode(code string) string {
	if len(code) != 8 {
		return code
	}
	return code[:4] + "-" + code[4:]
}
