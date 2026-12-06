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

package protocol

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"testing"
)

type discoverVectors struct {
	Info  string `json:"info"`
	Cases []struct {
		ID           string `json:"id"`
		RecipientD   string `json:"recipient_d"`
		RecipientPub string `json:"recipient_pub"`
		EphemeralD   string `json:"ephemeral_d"`
		Key          string `json:"key"`
		Plaintext    string `json:"plaintext"`
		Sealed       string `json:"sealed"`
	} `json:"cases"`
	Rejects []struct {
		ID         string `json:"id"`
		RecipientD string `json:"recipient_d"`
		Key        string `json:"key"`
		Sealed     string `json:"sealed"`
	} `json:"rejects"`
}

func b64d(t *testing.T, s string) []byte {
	t.Helper()
	b, err := DecodeBase64URL(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The shared vectors: SealDiscoveryWith reproduces each case's bytes,
// OpenDiscovery opens it, and every reject fails to open.
func TestDiscoverVectors(t *testing.T) {
	var v discoverVectors
	readVectorFile(t, "app-discover-v1-vectors.json", &v)
	if v.Info != DiscoverInfo || len(v.Cases) < 2 || len(v.Rejects) < 5 {
		t.Fatalf("vectors: %q %d %d", v.Info, len(v.Cases), len(v.Rejects))
	}
	for _, c := range v.Cases {
		r, err := ecdh.P256().NewPrivateKey(b64d(t, c.RecipientD))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(r.PublicKey().Bytes(), b64d(t, c.RecipientPub)) {
			t.Fatalf("%s: recipient_pub", c.ID)
		}
		e, err := ecdh.P256().NewPrivateKey(b64d(t, c.EphemeralD))
		if err != nil {
			t.Fatal(err)
		}
		sealed, err := SealDiscoveryWith(e, b64d(t, c.RecipientPub), c.Key, []byte(c.Plaintext))
		if err != nil || EncodeBase64URL(sealed) != c.Sealed {
			t.Errorf("%s: seal differs: %v", c.ID, err)
		}
		pt, err := OpenDiscovery(r, c.Key, b64d(t, c.Sealed))
		if err != nil || string(pt) != c.Plaintext {
			t.Errorf("%s: open: %v", c.ID, err)
		}
	}
	for _, c := range v.Rejects {
		r, err := ecdh.P256().NewPrivateKey(b64d(t, c.RecipientD))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := OpenDiscovery(r, c.Key, b64d(t, c.Sealed)); err == nil {
			t.Errorf("SECURE: reject %s opened", c.ID)
		}
	}
}

// A reply_key that is not an uncompressed P-256 point is refused: a
// compressed point, the wrong length, an off-curve point.
func TestCheckReplyKey(t *testing.T) {
	k, _ := ecdh.P256().GenerateKey(rand.Reader)
	good := k.PublicKey().Bytes()
	if err := CheckReplyKey(good); err != nil {
		t.Fatal(err)
	}
	off := bytes.Clone(good)
	off[64] ^= 1
	for name, b := range map[string][]byte{"short": good[:64], "compressed": append([]byte{2}, good[1:33]...), "off-curve": off, "tag": append([]byte{5}, good[1:]...)} {
		if CheckReplyKey(b) == nil {
			t.Errorf("SECURE: %s reply_key accepted", name)
		}
	}
	// Each seal uses a fresh ephemeral key: two seals of the same bytes differ.
	a, _ := SealDiscovery(good, "k", []byte("x"))
	b, _ := SealDiscovery(good, "k", []byte("x"))
	if bytes.Equal(a, b) {
		t.Error("SECURE: two seals share an ephemeral key")
	}
}

// discoverPermit signs an operation permit for act over doc.
func (g *guestFixture) discoverPermit(t *testing.T, sub string, act Action, doc []byte) []byte {
	t.Helper()
	op := OperationClaims{PermitClaims: g.base.PermitClaims, OpKey: "k1"}
	op.Subject = sub
	op.Resource, op.Action = g.f.Context.MachineID, act
	h := RequestHash(doc)
	op.RequestHash = EncodeBase64URL(h[:])
	jti := make([]byte, 16)
	_, _ = rand.Read(jti)
	op.PermitID = EncodeBase64URL(jti)
	op.PermitClaims.setTimes(g.now, OpPermitLifetime)
	tok, err := signJWS(TypOperation, g.kid, g.key, op)
	if err != nil {
		t.Fatal(err)
	}
	return []byte(tok)
}

// SECURE (ADR-0004 §4.4): app.discover is the owner's alone, needs its own
// action (an app.create permit does not admit it), and a session that did
// not negotiate control version 3 refuses it.
func TestSECUREAppDiscoverAdmission(t *testing.T) {
	g := newGuestFixture(t)
	doc := []byte(`{"key":"k1","kind":"app.discover","target":{"kind":"machine","id":"` + g.f.Context.MachineID + `"},"args":{"reply_key":"x"}}`)
	var re *RejectError
	if _, err := g.h.v.VerifyOperationRequest(g.discoverPermit(t, g.base.Subject, ActAppDiscover, doc), doc); err != nil {
		t.Fatalf("the owner's app.discover refused: %v", err)
	}
	if _, err := g.h.v.VerifyOperationRequest(g.discoverPermit(t, guestSub, ActAppDiscover, doc), doc); err == nil {
		t.Fatal("SECURE: a guest's app.discover admitted")
	}
	if _, err := g.h.v.VerifyOperationRequest(g.discoverPermit(t, g.base.Subject, ActAppCreate, doc), doc); err == nil {
		t.Fatal("SECURE: an app.create permit admitted app.discover")
	}
	g.h.v.mu.Lock()
	s := *g.h.v.session
	g.h.v.mu.Unlock()
	s.Discovery = false
	g.h.v.SetSession(s)
	_, err := g.h.v.VerifyOperationRequest(g.discoverPermit(t, g.base.Subject, ActAppDiscover, doc), doc)
	if !errors.As(err, &re) || re.Reason != ReasonScope {
		t.Fatalf("SECURE: app.discover on a session without version 3: %v", err)
	}
}
