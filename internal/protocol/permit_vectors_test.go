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
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"time"
)

type permitFile struct {
	Context struct {
		CPOrigin       string            `json:"cp_origin"`
		MachineID      string            `json:"machine_id"`
		KeyVersion     uint32            `json:"key_version"`
		Owner          map[string]string `json:"owner"`
		PolicyEpochMax uint64            `json:"policy_epoch_max"`
		Revoked        []string          `json:"revoked"`
		Resources      []Ref             `json:"resources"`
		CPNow          int64             `json:"cp_now"`
		Anchors        []struct {
			Kid string `json:"kid"`
			Pub string `json:"pub_hex"`
		} `json:"anchors"`
	} `json:"context"`
	Keys struct {
		Anchor struct {
			Kid  string `json:"kid"`
			Seed string `json:"seed_hex"`
		} `json:"anchor"`
	} `json:"keys"`
	Connection []permitCase `json:"connection"`
	Operation  []permitCase `json:"operation"`
	Replay     []struct {
		ID    string       `json:"id"`
		Kind  string       `json:"kind"`
		Steps []permitCase `json:"steps"`
	} `json:"replay"`
	OpRequest []permitCase `json:"operation_request"`
}

type permitCase struct {
	ID         string         `json:"id"`
	Token      string         `json:"token"`
	Payload    string         `json:"payload_json"`
	CID        string         `json:"binding_cid"`
	Transport  string         `json:"binding_transport"`
	OpKey      string         `json:"op_key"`
	ReqHash    string         `json:"request_hash_hex"`
	OK         bool           `json:"ok"`
	Reason     string         `json:"reason"`
	Grant      map[string]any `json:"grant"`
	PermitHash string         `json:"permit_hash_hex"`
	SignedByGo bool           `json:"signed_by_go"`
	AdvanceS   int64          `json:"advance_s"`
	RequestHex string         `json:"request_hex"`
}

// testBrowserCert stands in for the browser's DTLS certificate (DER); the
// vectors' cnf is its SHA-256.
var testBrowserCert = []byte("browser certificate DER (test)")

func loadPermits(t testing.TB) *permitFile {
	var f permitFile
	readVectorFile(t, "permit-v1-vectors.json", &f)
	return &f
}

// testHost is a verifier built from the vector context.
type testHost struct {
	v      *PermitVerifier
	clock  *fakeClock
	policy *fakePolicy
	res    map[Ref]bool
	shares *fakeShares
}

func newTestHost(t testing.TB, f *permitFile) *testHost {
	t.Helper()
	ctx := f.Context
	h := &testHost{
		clock:  &fakeClock{},
		policy: &fakePolicy{max: ctx.PolicyEpochMax, revoked: map[string]bool{}},
		res:    map[Ref]bool{},
		shares: &fakeShares{m: map[string]Share{}},
	}
	for _, id := range ctx.Revoked {
		h.policy.revoked[id] = true
	}
	for _, r := range ctx.Resources {
		h.res[r] = true
	}
	v, err := NewPermitVerifier(VerifierConfig{
		CPOrigin:   ctx.CPOrigin,
		MachineID:  ctx.MachineID,
		KeyVersion: ctx.KeyVersion,
		Owner:      Principal{Issuer: ctx.Owner["iss"], Subject: ctx.Owner["sub"], Tenant: ctx.Owner["ten"]},
		Policy:     h.policy,
		Resources:  func(r Ref) bool { return h.res[r] },
		Shares:     h.shares,
		Clock:      h.clock,
	})
	if err != nil {
		t.Fatal(err)
	}
	anchors := map[string][]byte{}
	for _, a := range ctx.Anchors {
		anchors[a.Kid] = unhex(t, a.Pub)
	}
	set, err := NewAnchorSet(anchors)
	if err != nil {
		t.Fatal(err)
	}
	v.SetSession(Session{Anchors: set, CPTime: NewCPTime(time.Unix(ctx.CPNow, 0), 0), Sharing: true, Discovery: true, AppSharing: true})
	h.v = v
	return h
}

// grantJSON renders a grant in the vectors' shape.
func grantJSON(g Grant, transport Transport) map[string]any {
	m := map[string]any{
		"permit_id":    g.PermitID,
		"principal":    map[string]any{"iss": g.Principal.Issuer, "sub": g.Principal.Subject, "ten": g.Principal.Tenant},
		"machine":      g.Machine,
		"policy_epoch": float64(g.PolicyEpoch),
		"not_after":    float64(g.NotAfter.Unix()),
	}
	if len(g.Scopes) == 1 {
		s := g.Scopes[0]
		m["resource"] = map[string]any{"kind": string(s.Resource.Kind), "id": s.Resource.ID}
		acts := make([]any, len(s.Actions))
		for i, a := range s.Actions {
			acts[i] = string(a)
		}
		m["actions"] = acts
	} else {
		m["scopes"] = len(g.Scopes)
	}
	if transport != "" {
		m["transport"] = string(transport)
	}
	return m
}

func reasonOf(err error) string {
	if err == nil {
		return "accepted"
	}
	var re *RejectError
	if errors.As(err, &re) {
		return string(re.Reason)
	}
	return "not a RejectError: " + err.Error()
}

func runConnection(t *testing.T, h *testHost, c permitCase) {
	t.Helper()
	l, err := h.v.VerifyConnection([]byte(c.Token), ConnBinding{CID: c.CID, Transport: Transport(c.Transport)})
	if !c.OK {
		if err == nil {
			t.Errorf("%s: accepted, want reason %q", c.ID, c.Reason)
			return
		}
		if got := reasonOf(err); got != c.Reason {
			t.Errorf("%s: reason %q, want %q (%v)", c.ID, got, c.Reason, err)
		}
		return
	}
	if err != nil {
		t.Errorf("%s: rejected: %v", c.ID, err)
		return
	}
	// A lease grants nothing until the handshake is complete: the answer
	// carries cnf, and the peer presented the certificate it names. Every
	// accepted vector is bound to the same test certificate.
	if _, live := l.Grant(); live {
		t.Errorf("%s: lease grants before the handshake", c.ID)
	}
	if err := l.AcceptAnswer(answerSDP(sha256.Sum256(testBrowserCert))); err != nil {
		t.Errorf("%s: answer: %v", c.ID, err)
	}
	if err := l.CheckPeerCertificate(testBrowserCert); err != nil {
		t.Errorf("%s: certificate: %v", c.ID, err)
	}
	g, live := l.Grant()
	if !live {
		t.Errorf("%s: lease not live", c.ID)
	}
	var want map[string]any
	b, _ := json.Marshal(c.Grant)
	_ = json.Unmarshal(b, &want)
	if got := grantJSON(g, l.Transport()); !reflect.DeepEqual(got, want) {
		t.Errorf("%s: grant\n got %v\nwant %v", c.ID, got, want)
	}
	if got := hex.EncodeToString(l.permitHash[:]); got != c.PermitHash {
		t.Errorf("%s: permit hash %s, want %s", c.ID, got, c.PermitHash)
	}
}

func runOperation(t *testing.T, h *testHost, c permitCase) {
	t.Helper()
	var rh [32]byte
	copy(rh[:], unhex(t, c.ReqHash))
	g, err := h.v.ForOperation([]byte(c.Token), c.OpKey, rh)
	if !c.OK {
		if err == nil {
			t.Errorf("%s: accepted, want reason %q", c.ID, c.Reason)
			return
		}
		if got := reasonOf(err); got != c.Reason {
			t.Errorf("%s: reason %q, want %q (%v)", c.ID, got, c.Reason, err)
		}
		return
	}
	if err != nil {
		t.Errorf("%s: rejected: %v", c.ID, err)
		return
	}
	var want map[string]any
	b, _ := json.Marshal(c.Grant)
	_ = json.Unmarshal(b, &want)
	if got := grantJSON(g, ""); !reflect.DeepEqual(got, want) {
		t.Errorf("%s: grant\n got %v\nwant %v", c.ID, got, want)
	}
}

func TestPermitVectorsConnection(t *testing.T) {
	f := loadPermits(t)
	if len(f.Connection) < 100 {
		t.Fatalf("only %d connection vectors", len(f.Connection))
	}
	for _, c := range f.Connection {
		runConnection(t, newTestHost(t, f), c)
	}
}

func TestPermitVectorsOperation(t *testing.T) {
	f := loadPermits(t)
	for _, c := range f.Operation {
		runOperation(t, newTestHost(t, f), c)
	}
}

func TestPermitVectorsReplay(t *testing.T) {
	f := loadPermits(t)
	for _, r := range f.Replay {
		h := newTestHost(t, f)
		for _, s := range r.Steps {
			s.ID = r.ID + "/" + s.ID
			h.clock.Advance(time.Duration(s.AdvanceS) * time.Second)
			switch r.Kind {
			case "connection":
				runConnection(t, h, s)
			case "operation":
				runOperation(t, h, s)
			default:
				t.Fatalf("%s: unknown kind %q", r.ID, r.Kind)
			}
		}
	}
}

func TestPermitVectorsOperationRequest(t *testing.T) {
	f := loadPermits(t)
	if len(f.OpRequest) == 0 {
		t.Fatal("no operation_request vectors")
	}
	for _, c := range f.OpRequest {
		h := newTestHost(t, f)
		g, doc, err := h.v.ForOperationRequest([]byte(c.Token), unhex(t, c.RequestHex))
		if !c.OK {
			if err == nil {
				t.Errorf("%s: accepted, want reason %q", c.ID, c.Reason)
			} else if got := reasonOf(err); got != c.Reason {
				t.Errorf("%s: reason %q, want %q (%v)", c.ID, got, c.Reason, err)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: rejected: %v", c.ID, err)
			continue
		}
		var want map[string]any
		b, _ := json.Marshal(c.Grant)
		_ = json.Unmarshal(b, &want)
		if got := grantJSON(g, ""); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: grant\n got %v\nwant %v", c.ID, got, want)
		}
		if doc.Key != "opkey-terminal.create" || doc.Kind != ActTerminalCreate ||
			doc.Target != (Ref{Kind: KindMachine, ID: f.Context.MachineID}) || len(doc.Args) == 0 {
			t.Errorf("%s: document %+v", c.ID, doc)
		}
	}
}

// TestSignerReproducesVectors: the CP's signer emits exactly the vector
// tokens marked signed_by_go (member order and bytes included).
func TestSignerReproducesVectors(t *testing.T) {
	f := loadPermits(t)
	key := ed25519.NewKeyFromSeed(unhex(t, f.Keys.Anchor.Seed))
	n := 0
	for _, c := range append(append([]permitCase{}, f.Connection...), f.Operation...) {
		if !c.SignedByGo {
			continue
		}
		var tok string
		var err error
		if c.CID != "" {
			var claims ConnectionClaims
			if err := json.Unmarshal([]byte(c.Payload), &claims); err != nil {
				t.Fatal(err)
			}
			tok, err = SignConnectionPermit(claims, time.Unix(claims.IssuedAt, 0), f.Keys.Anchor.Kid, key)
		} else {
			var claims OperationClaims
			if err := json.Unmarshal([]byte(c.Payload), &claims); err != nil {
				t.Fatal(err)
			}
			tok, err = SignOperationPermit(claims, time.Unix(claims.IssuedAt, 0), f.Keys.Anchor.Kid, key)
		}
		if err != nil {
			t.Fatalf("%s: %v", c.ID, err)
		}
		if tok != c.Token {
			t.Errorf("%s: signer output differs\n got %s\nwant %s", c.ID, tok, c.Token)
		}
		n++
	}
	if n != 2 {
		t.Fatalf("%d signed_by_go vectors, want 2", n)
	}
}
