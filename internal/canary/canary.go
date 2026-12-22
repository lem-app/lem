// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package canary finds a planted text in what a test collected, in whatever form it was written.
package canary

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"strings"
)

// The forms a text can be found in: as it is, as JSON writes it, and in either base64 at each of
// the three places it can start.
func formsOf(secret string) []string {
	j, _ := json.Marshal(secret)
	out := []string{secret, strings.Trim(string(j), `"`)}
	for pad := range 3 {
		b := append(make([]byte, pad), secret...)
		// Without the characters that also hold bits of what is before and after it.
		from, to := (pad*8+5)/6, len(b)*8/6
		out = append(out, base64.RawStdEncoding.EncodeToString(b)[from:to], base64.RawURLEncoding.EncodeToString(b)[from:to])
	}
	return out
}

// In says where the secret is, in any form.
func In(where map[string][]byte, secret string) []string {
	var found []string
	for name, b := range where {
		for _, f := range formsOf(secret) {
			if bytes.Contains(b, []byte(f)) {
				found = append(found, name)
				break
			}
		}
	}
	return found
}
