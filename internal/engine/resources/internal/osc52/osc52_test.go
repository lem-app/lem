// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package osc52

import (
	"bytes"
	"encoding/base64"
	"testing"
)

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func TestTextAndSet(t *testing.T) {
	for _, c := range []struct {
		in string
		ok bool
	}{
		{b64("hello"), true},
		{b64("héllo ✓"), true},
		{base64.StdEncoding.EncodeToString([]byte{0xff, 0xfe}), false}, // not UTF-8
		{"QQ==", true},
		{"QR==", false}, // non-canonical: stray bits
		{"", false},
		{base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("a"), MaxText)), true},
		{base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("a"), MaxText+1)), false},
	} {
		if _, ok := Text([]byte(c.in)); ok != c.ok {
			t.Errorf("Text(%.20q) ok=%v, want %v", c.in, ok, c.ok)
		}
	}
	if got := string(Set([]byte("QUFB"))); got != "\x1b]52;c;QUFB\x07" {
		t.Fatalf("Set: %q", got)
	}
}
