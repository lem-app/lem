// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// TestCommittedVectorsAreGenerated: the files in protocol/ are exactly
// what this generator writes. A hand edit, or a generator change without
// regenerating, fails here.
func TestCommittedVectorsAreGenerated(t *testing.T) {
	files, err := generate()
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 3 {
		t.Fatalf("generated %d files, want 3", len(files))
	}
	for name, want := range files {
		got, err := os.ReadFile(filepath.Join("..", "..", "..", "protocol", name))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("protocol/%s differs from the generator's output; run go run ./internal/protocol/vectorgen -out protocol", name)
		}
	}
}

// TestGeneratorIsDeterministic: two runs give the same bytes.
func TestGeneratorIsDeterministic(t *testing.T) {
	a, err := generate()
	if err != nil {
		t.Fatal(err)
	}
	b, err := generate()
	if err != nil {
		t.Fatal(err)
	}
	for name := range a {
		if !bytes.Equal(a[name], b[name]) {
			t.Errorf("%s differs between runs", name)
		}
	}
}
