// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package screen

import (
	"bytes"
	"encoding/base64"
	"testing"
)

// An empty copy is the word for one too long to take: a program's own empty clipboard write,
// with or without targets, is no copy at all, and is not taken for one too long.
func TestClipboardEmptyIsOnlyTooLong(t *testing.T) {
	p := NewPool(Limits{})
	defer p.Close()
	s, _ := p.New(80, 24)
	long := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("a"), 120000))
	for _, c := range []struct {
		name, in string
		want     []int
	}{
		{"empty", "\x1b]52;c;\a", nil},
		{"empty, no targets", "\x1b]52;;\x1b\\", nil},
		{"a query", "\x1b]52;c;?\a", nil},
		{"a copy", "\x1b]52;c;" + base64.StdEncoding.EncodeToString([]byte("hi")) + "\a", []int{2}},
		{"too long", "\x1b]52;c;" + long + "\a", []int{0}},
		{"too long, targets unknown", "\x1b]52;z;" + long + "\a", nil},
	} {
		in := []byte(c.in)
		for len(in) > 0 {
			n := min(len(in), 4096)
			s.Write(in[:n])
			in = in[n:]
		}
		var got []int
		for _, x := range s.Effects().Clipboard {
			got = append(got, len(x))
		}
		if len(got) != len(c.want) || len(got) == 1 && got[0] != c.want[0] {
			t.Errorf("%s: copies of %v, want %v", c.name, got, c.want)
		}
	}
}
