// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The clipboard string's payload: its bounds, the strict base64 a program copy must be, and the
// one sequence the frame is sent. A query ('?') is never a payload: nothing here can answer it.
package osc52

import (
	"bytes"
	"encoding/base64"
	"unicode/utf8"
)

const (
	// Must stay in step with the frame's cap, term.js PROGRAM_COPY.maxBytes.
	MaxText    = 100 * 1024
	MaxPayload = (MaxText + 2) / 3 * 4
	MaxTargets = 16

	bel = 0x07
)

func Strict(b []byte) bool {
	n := len(b)
	if n == 0 || n%4 != 0 || n > MaxPayload {
		return false
	}
	pad := 0
	if b[n-1] == '=' {
		pad++
		if b[n-2] == '=' {
			pad++
		}
	}
	return bytes.IndexByte(b[:n-pad], '=') < 0
}

func Text(b64 []byte) ([]byte, bool) {
	if !Strict(b64) {
		return nil, false
	}
	out := make([]byte, base64.StdEncoding.DecodedLen(len(b64)))
	n, err := base64.StdEncoding.Strict().Decode(out, b64)
	if err != nil || n == 0 || n > MaxText || !utf8.Valid(out[:n]) {
		return nil, false
	}
	return out[:n], true
}

func Set(b64 []byte) []byte {
	out := make([]byte, 0, len(b64)+8)
	out = append(out, "\x1b]52;c;"...)
	out = append(out, b64...)
	return append(out, bel)
}
