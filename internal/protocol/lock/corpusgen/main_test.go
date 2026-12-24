// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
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

// Locks made in the first version are read for good: what their statements, states and chains are, and
// what is refused, may never change.
func TestTheFirstVersionIsAsItWas(t *testing.T) {
	c := firstVersion()
	b, err := generate([]any{c.Statements, c.Packaging, c.States, c.Cases, c.Runs, c.Files})
	if err != nil {
		t.Fatal(err)
	}
	const want = "b02c424257f348a67c4fa375f395f36ba0309ab35ec7d92d7802c4d61090a777"
	if got := sha256.Sum256(b); hex.EncodeToString(got[:]) != want {
		t.Errorf("the first version's cases hash to %x, not %s: an engine or a page of today would read an old lock differently", got, want)
	}
}
