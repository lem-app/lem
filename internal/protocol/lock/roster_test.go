// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"bytes"
	"errors"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
)

func TestRosterStatements(t *testing.T) {
	for _, c := range readCorpus(t).Rosters.Statements {
		t.Run(c.ID, func(t *testing.T) {
			if f := c.Fields; f != nil {
				r := Roster{LockID: [32]byte(f.LockID), AccountID: f.AccountID, Epoch: [32]byte(f.Epoch), Seq: f.Seq}
				for _, m := range f.Machines {
					r.Machines = append(r.Machines, RosterMachine{ID: m.ID, KeyVersion: m.KeyVersion, KeyAlg: m.Alg, KeyID: protocol.KeyID(m.KeyID)})
				}
				got, err := r.Encode()
				wantRefusal(t, err, c.Want)
				if err == nil && !bytes.Equal(got, c.Encoding) {
					t.Fatalf("encoding differs:\n got %x\nwant %x", got, []byte(c.Encoding))
				}
			}
			if h := Challenge(c.Encoding); !bytes.Equal(h[:], c.Challenge) {
				t.Fatalf("challenge %x, want %x", h, []byte(c.Challenge))
			}
			back, err := DecodeRoster(c.Encoding)
			wantRefusal(t, err, c.Want)
			if err != nil {
				return
			}
			if again, err := back.Encode(); err != nil || !bytes.Equal(again, c.Encoding) {
				t.Fatalf("decoded and encoded again it differs: %v", err)
			}
			if head, err := back.Head(); err != nil || !bytes.Equal(head[:], c.Head) {
				t.Errorf("head %x (%v), want %x", head, err, []byte(c.Head))
			}
		})
	}
}

func TestSignedRosters(t *testing.T) {
	corpus := readCorpus(t)
	for _, c := range corpus.Rosters.Cases {
		t.Run(c.ID, func(t *testing.T) {
			state := corpus.state(t, c.State)
			signed, err := DecodeSigned(c.Signed)
			if err != nil {
				t.Fatal(err)
			}
			r, err := state.VerifyRoster(signed)
			taken := err == nil
			if err == nil && c.Held != nil {
				held, herr := DecodeRoster(c.Held)
				if herr != nil {
					t.Fatal(herr)
				}
				taken, err = r.Follows(held)
			}
			wantRefusal(t, err, c.Want)
			if taken != c.Taken {
				t.Errorf("taken: %t, want %t", taken, c.Taken)
			}
			if c.Want != "" {
				return
			}
			if _, err := state.Apply(signed); !errors.Is(err, ErrKind) {
				t.Errorf("as a Change: %v", err)
			}
			if _, err := state.VerifyPass(signed, time.Unix(0, 0)); !errors.Is(err, ErrKind) {
				t.Errorf("as a pass: %v", err)
			}
		})
	}
}
