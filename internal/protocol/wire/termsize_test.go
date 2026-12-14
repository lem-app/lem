// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// TestSizeVectors: DecodeSize accepts exactly the vectors marked ok, with
// the size they name, and EncodeSize gives them back byte for byte. The
// frame (internal/control/web/test/term.test.mjs) checks the same file.
func TestSizeVectors(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(root, "protocol", "vectors", "wire", "terminal-size.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Cases []struct {
			ID, Hex    string
			OK         bool
			Cols, Rows uint16
		}
	}
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) < 8 {
		t.Fatal("too few vectors")
	}
	for _, c := range f.Cases {
		p, _ := hex.DecodeString(c.Hex)
		cols, rows, err := DecodeSize(p)
		if (err == nil) != c.OK {
			t.Errorf("%s: ok %v, got %v", c.ID, c.OK, err)
			continue
		}
		if !c.OK {
			continue
		}
		if cols != c.Cols || rows != c.Rows {
			t.Errorf("%s: %dx%d, want %dx%d", c.ID, cols, rows, c.Cols, c.Rows)
		}
		if !bytes.Equal(EncodeSize(cols, rows), p) {
			t.Errorf("%s: no round trip", c.ID)
		}
	}
}
