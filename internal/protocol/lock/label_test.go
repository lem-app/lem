// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestLabels(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "protocol", "lock-names-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		NamesKey struct {
			LockID text `json:"lock_id"`
			Key    text `json:"key"`
			ID     text `json:"id"`
		} `json:"names_key"`
		Sealed []struct {
			corpusPasskey
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"sealed"`
		Labels []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
			Good bool   `json:"good"`
		} `json:"labels"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Sealed) == 0 || len(v.Labels) == 0 {
		t.Fatal("no cases")
	}
	lockID, key := [32]byte(v.NamesKey.LockID), [32]byte(v.NamesKey.Key)
	if got := NamesKeyID(lockID, key); got != [32]byte(v.NamesKey.ID) {
		t.Errorf("the names key's ID is %x, want %x", got, []byte(v.NamesKey.ID))
	}
	for _, c := range v.Sealed {
		p := Passkey{CredentialID: c.CredentialID, Algorithm: Algorithm(c.Algorithm), PublicKey: c.PublicKey, SealedName: c.SealedName}
		if got := p.Label(lockID, key); got != c.Name {
			t.Errorf("%s: %q, want %q", c.ID, got, c.Name)
		}
	}
	for _, c := range v.Labels {
		if got := ValidLabel(c.Name); got != c.Good {
			t.Errorf("%s: %q is taken: %v", c.ID, c.Name, got)
		}
	}
}

// Written with names or a way to reach a passkey and no names key, a statement would lose them.
func TestTheFirstVersionHoldsNoNames(t *testing.T) {
	c := readCorpus(t)
	for name, bend := range map[string]func(*Passkey){
		"a name":     func(p *Passkey) { p.SealedName = make([]byte, SealedNameLen) },
		"transports": func(p *Passkey) { p.Transports = 1 },
	} {
		trust := c.state(t, "unnamed").Trust()
		bend(&trust.Passkeys[0])
		_, err := State{trust}.Encode()
		t.Run(name, func(t *testing.T) { wantRefusal(t, err, ErrNamesKey) })
	}
}
