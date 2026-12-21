// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package cptest

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"strconv"
	"testing"

	"github.com/lem-app/lem/internal/protocol"
)

// A browser's roster for a test: one chain, grown by machine pins as more of it is asked for, so
// each Texts(n) extends every shorter one. The control plane stores only a chain that verifies
// and extends the one stored.
type Roster struct {
	t       testing.TB
	key     *ecdsa.PrivateKey
	head    protocol.RosterHead
	a       [32]byte
	entries []protocol.RosterEntry
}

func NewRoster(t testing.TB) *Roster {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	box, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	r := &Roster{t: t, key: k}
	var root [32]byte
	_, _ = rand.Read(root[:])
	_, _ = rand.Read(r.a[:])
	e, err := protocol.NewRosterGenesis(rand.Reader, k, [65]byte(box.PublicKey().Bytes()), r.a, root)
	if err != nil {
		t.Fatal(err)
	}
	if r.head, err = protocol.VerifyGenesis(e); err != nil {
		t.Fatal(err)
	}
	r.entries = []protocol.RosterEntry{e}
	return r
}

// The chain's first n entries, as JSON texts.
func (r *Roster) Texts(n int) []string {
	r.t.Helper()
	for len(r.entries) < n {
		var e protocol.RosterEntry
		var err error
		if (r.head.Seq+1)%protocol.RosterCheckpointEvery == 0 {
			e, err = protocol.NewRosterCheckpoint(rand.Reader, r.key, r.head, r.a)
		} else {
			e, err = protocol.NewRosterMachine(rand.Reader, r.key, r.head, protocol.RosterMachinePin{
				ID: "m_" + strconv.Itoa(len(r.entries)), Key: [32]byte{1}, KeyVersion: 1})
		}
		if err != nil {
			r.t.Fatal(err)
		}
		if r.head, err = protocol.ExtendRoster(r.head, []protocol.RosterEntry{e}); err != nil {
			r.t.Fatal(err)
		}
		r.entries = append(r.entries, e)
	}
	out := make([]string, n)
	for i, e := range r.entries[:n] {
		b, err := e.MarshalJSON()
		if err != nil {
			r.t.Fatal(err)
		}
		out[i] = string(b)
	}
	return out
}
