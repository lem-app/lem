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
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// TestHistoryVectors: the decoders accept exactly the vectors marked ok,
// with the fields they name, and encode them back byte for byte. The frame
// (internal/control/web/test/term.test.mjs) checks the same file.
func TestHistoryVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(root, "protocol", "vectors", "wire", "terminal-history.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Requests []struct {
			ID, Hex string
			OK      bool
			Op      byte
			Snap    uint32
			From    uint32
			Lines   uint16
		}
		Answers []struct {
			ID, Hex string
			OK      bool
			Op      byte
			Snap    uint32
			Total   uint32
			From    uint32
			Count   uint16
			Flags   byte
			Text    string
		}
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Requests) < 10 || len(f.Answers) < 10 {
		t.Fatal("too few vectors")
	}
	for _, c := range f.Requests {
		p, _ := hex.DecodeString(c.Hex)
		r, err := DecodeHistoryRequest(p)
		if (err == nil) != c.OK {
			t.Errorf("request %s: ok %v, got %v", c.ID, c.OK, err)
			continue
		}
		if !c.OK {
			continue
		}
		if want := (HistoryRequest{c.Op, c.Snap, c.From, c.Lines}); r != want {
			t.Errorf("request %s: %+v, want %+v", c.ID, r, want)
		}
		if !bytes.Equal(EncodeHistoryRequest(r), p) {
			t.Errorf("request %s: no round trip", c.ID)
		}
	}
	for _, c := range f.Answers {
		p, _ := hex.DecodeString(c.Hex)
		a, err := DecodeHistoryAnswer(p)
		if (err == nil) != c.OK {
			t.Errorf("answer %s: ok %v, got %v", c.ID, c.OK, err)
			continue
		}
		if !c.OK {
			continue
		}
		want := HistoryAnswer{c.Op, c.Snap, c.Total, c.From, c.Count, c.Flags, []byte(c.Text)}
		if a.Op != want.Op || a.Snap != want.Snap || a.Total != want.Total || a.From != want.From ||
			a.Count != want.Count || a.Flags != want.Flags || !bytes.Equal(a.Text, want.Text) {
			t.Errorf("answer %s: %+v, want %+v", c.ID, a, want)
		}
		if !bytes.Equal(EncodeHistoryAnswer(a), p) {
			t.Errorf("answer %s: no round trip", c.ID)
		}
	}
}
