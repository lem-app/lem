// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestNames(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "protocol", "lock-names-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Passkeys []struct {
			corpusPasskey
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"passkeys"`
		Hashes []struct {
			ID   string `json:"id"`
			Hash text   `json:"hash"`
			Name string `json:"name"`
		} `json:"hashes"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Passkeys) == 0 || len(v.Hashes) == 0 {
		t.Fatal("no cases")
	}
	seen := map[string]string{}
	for _, c := range v.Passkeys {
		got := Passkey{CredentialID: c.CredentialID, Algorithm: Algorithm(c.Algorithm), PublicKey: c.PublicKey}.Name()
		if got != c.Name {
			t.Errorf("%s: %s, want %s", c.ID, got, c.Name)
		}
		if other, ok := seen[got]; ok {
			t.Errorf("%s has the name of %s", c.ID, other)
		}
		seen[got] = c.ID
	}
	for _, c := range v.Hashes {
		if got := ShortHash([32]byte(c.Hash)); got != c.Name {
			t.Errorf("%s: %s, want %s", c.ID, got, c.Name)
		}
	}
}
