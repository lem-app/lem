// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// A hand edit, or a generator change without regenerating, fails here.
func TestCommittedCorpusIsGenerated(t *testing.T) {
	for file, of := range files {
		want, err := generate(of())
		if err != nil {
			t.Fatal(err)
		}
		got, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "protocol", file))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("protocol/%s differs from the generator's output; run go run ./internal/protocol/lock/corpusgen -out protocol", file)
		}
	}
}
