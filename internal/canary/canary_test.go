// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package canary

import (
	"encoding/base64"
	"strings"
	"testing"
)

func TestFindsBase64AtAnyPlace(t *testing.T) {
	const secret = "canary-7731"
	for pad := range 7 {
		text := strings.Repeat("x", pad) + secret + "tail"
		for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawURLEncoding} {
			if len(In(map[string][]byte{"b": []byte(enc.EncodeToString([]byte(text)))}, secret)) != 1 {
				t.Errorf("not found %d bytes in", pad)
			}
		}
	}
}
