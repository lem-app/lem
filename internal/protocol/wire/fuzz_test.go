// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"encoding/json"
	"testing"
)

// FuzzDecode: arbitrary bytes on every channel. Decoding must not panic,
// whatever it accepts must decode into its Go type and re-encode to bytes
// that are themselves accepted as the same message, and those bytes must
// decode to an equal value.
func FuzzDecode(f *testing.F) {
	for _, ch := range Contract().Channels {
		for _, c := range loadCases(f, ch.Name) {
			f.Add(ch.Name, c.Name, []byte(c.JSON))
		}
	}
	f.Fuzz(func(t *testing.T, channel, name string, raw []byte) {
		if _, ok := Contract().Channel(channel); !ok {
			return
		}
		if channel != ChanHTTP {
			name = ""
		}
		v, err := Decode(channel, name, raw)
		if err != nil {
			return
		}
		b, err := reencode(channel, v)
		if err != nil {
			t.Fatalf("accepted %q but cannot re-encode it: %v", raw, err)
		}
		v2, err := Decode(channel, name, b)
		if err != nil {
			t.Fatalf("re-encoding %q is refused: %v", b, err)
		}
		j1, _ := json.Marshal(v)
		j2, _ := json.Marshal(v2)
		if string(j1) != string(j2) {
			t.Fatalf("round trip changed the value: %s vs %s", j1, j2)
		}
	})
}
