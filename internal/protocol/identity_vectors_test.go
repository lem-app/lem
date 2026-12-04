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
	"encoding/hex"
	"encoding/json"
	"fmt"
	"testing"
)

// outcome is what an implementation produced for one vector: whether it
// accepted, and its output in the vector's encoding. The browser module
// computes the same map (internal/control/web/test/vectors.mjs), and
// TestGoAndJSAgree compares the two.
type outcome struct {
	OK    bool   `json:"ok"`
	Value string `json:"value"`
}

type identityFile struct {
	Domain []struct {
		ID, Tag, Hex string
	} `json:"domain"`
	Str16     []ioCase      `json:"str16"`
	Base64URL []ioCase      `json:"base64url"`
	Origin    []ioCase      `json:"origin"`
	Messages  []messageCase `json:"messages"`
	Ed25519   struct {
		SmallOrderY []string `json:"small_order_y_hex"`
		PublicKey   []struct {
			ID  string `json:"id"`
			Pub string `json:"pub_hex"`
			OK  bool   `json:"ok"`
		} `json:"public_key"`
		Verify []struct {
			ID  string `json:"id"`
			Pub string `json:"pub_hex"`
			Msg string `json:"msg_hex"`
			Sig string `json:"sig_hex"`
			OK  bool   `json:"ok"`
		} `json:"verify"`
	} `json:"ed25519"`
	SDP []struct {
		ID          string `json:"id"`
		SDP         string `json:"sdp"`
		OK          bool   `json:"ok"`
		Fingerprint string `json:"fingerprint_hex"`
	} `json:"sdp_fingerprint"`
	HumanFP []struct {
		ID          string `json:"id"`
		Pub         string `json:"pub_hex"`
		Fingerprint string `json:"fingerprint"`
	} `json:"human_fingerprint"`
	PermitHash []struct {
		ID     string `json:"id"`
		Permit string `json:"permit"`
		Hash   string `json:"hash_hex"`
	} `json:"permit_hash"`
	X5t []struct {
		ID          string `json:"id"`
		Fingerprint string `json:"fingerprint_hex"`
		X5t         string `json:"x5t#S256"`
	} `json:"x5t_s256"`
	Offer         []offerCase `json:"offer"`
	EnrollmentKey []struct {
		ID  string `json:"id"`
		Pub string `json:"pub_hex"`
		OK  bool   `json:"ok"`
	} `json:"enrollment_key"`
	RequestHash []struct {
		ID   string `json:"id"`
		Hex  string `json:"request_hex"`
		Hash string `json:"hash_hex"`
	} `json:"request_hash"`
	Keys struct {
		Device struct {
			Seed string `json:"seed_hex"`
		} `json:"device"`
	} `json:"keys"`
}

type ioCase struct {
	ID    string `json:"id"`
	Input string `json:"input"`
	OK    bool   `json:"ok"`
	Hex   string `json:"hex"`
}

type messageCase struct {
	ID        string                     `json:"id"`
	Layout    string                     `json:"layout"`
	Roles     []string                   `json:"roles"`
	Fields    map[string]json.RawMessage `json:"fields"`
	OK        bool                       `json:"ok"`
	Hex       string                     `json:"hex"`
	Signature string                     `json:"signature_hex"`
}

type offerCase struct {
	ID          string `json:"id"`
	CPOrigin    string `json:"cp_origin"`
	CID         string `json:"cid"`
	MachineID   string `json:"machine_id"`
	KeyVersion  uint64 `json:"key_version"`
	Permit      string `json:"permit"`
	HostKey     string `json:"host_key"`
	Proof       string `json:"proof"`
	OfferSDP    string `json:"offer_sdp"`
	OK          bool   `json:"ok"`
	Fingerprint string `json:"fingerprint_hex"`
}

// The top-level members of identity-v1-vectors.json this test consumes.
// A new section fails TestIdentityVectorSections until a test reads it.
var identitySections = []string{
	"$comment", "version", "roles", "keys", "normalization",
	"domain", "str16", "base64url", "origin", "messages", "ed25519",
	"sdp_fingerprint", "human_fingerprint", "permit_hash", "x5t_s256", "offer",
	"enrollment_key", "request_hash",
}

func TestIdentityVectorSections(t *testing.T) {
	var raw map[string]json.RawMessage
	readVectorFile(t, "identity-v1-vectors.json", &raw)
	want := map[string]bool{}
	for _, s := range identitySections {
		want[s] = true
		if _, ok := raw[s]; !ok {
			t.Errorf("section %q missing from the vector file", s)
		}
	}
	for k := range raw {
		if !want[k] {
			t.Errorf("section %q is not consumed by any Go test", k)
		}
	}
}

// expectedIdentity is the file's expectation for every case, keyed
// "section/id". Rejected cases have an empty value.
func expectedIdentity(f *identityFile) map[string]outcome {
	m := map[string]outcome{}
	put := func(sec, id string, ok bool, v string) {
		if !ok {
			v = ""
		}
		m[sec+"/"+id] = outcome{OK: ok, Value: v}
	}
	for _, c := range f.Domain {
		put("domain", c.ID, true, c.Hex)
	}
	for _, c := range f.Str16 {
		put("str16", c.ID, c.OK, c.Hex)
	}
	for _, c := range f.Base64URL {
		put("base64url", c.ID, c.OK, c.Hex)
	}
	for _, c := range f.Origin {
		put("origin", c.ID, c.OK, "")
	}
	for _, c := range f.Messages {
		put("messages", c.ID, c.OK, c.Hex)
	}
	for _, c := range f.Ed25519.PublicKey {
		put("public_key", c.ID, c.OK, "")
	}
	for _, c := range f.Ed25519.Verify {
		put("verify", c.ID, c.OK, "")
	}
	for _, c := range f.SDP {
		put("sdp", c.ID, c.OK, c.Fingerprint)
	}
	for _, c := range f.HumanFP {
		put("human", c.ID, true, c.Fingerprint)
	}
	for _, c := range f.PermitHash {
		put("permit_hash", c.ID, true, c.Hash)
	}
	for _, c := range f.X5t {
		put("x5t", c.ID, true, c.X5t)
	}
	for _, c := range f.Offer {
		put("offer", c.ID, c.OK, c.Fingerprint)
	}
	for _, c := range f.EnrollmentKey {
		put("enrollment_key", c.ID, c.OK, "")
	}
	for _, c := range f.RequestHash {
		put("request_hash", c.ID, true, c.Hash)
	}
	return m
}

// computeIdentity runs this package over every input. browserOnly limits
// it to the cases the browser module implements.
func computeIdentity(t testing.TB, f *identityFile, browserOnly bool) map[string]outcome {
	m := map[string]outcome{}
	res := func(sec, id string, v string, err error) {
		if err != nil {
			m[sec+"/"+id] = outcome{}
			return
		}
		m[sec+"/"+id] = outcome{OK: true, Value: v}
	}
	for _, c := range f.Domain {
		res("domain", c.ID, hex.EncodeToString(appendDomain(nil, c.Tag)), nil)
	}
	for _, c := range f.Str16 {
		b, err := appendStr16(nil, "s", c.Input)
		res("str16", c.ID, hex.EncodeToString(b), err)
	}
	for _, c := range f.Base64URL {
		// The decoder alone decides. The encoder is checked separately, on
		// accepted inputs only, so it cannot mask a lax decoder.
		b, err := DecodeBase64URL(c.Input)
		if err == nil && EncodeBase64URL(b) != c.Input {
			t.Errorf("base64url/%s: encoder does not reproduce %q", c.ID, c.Input)
		}
		res("base64url", c.ID, hex.EncodeToString(b), err)
	}
	for _, c := range f.Origin {
		res("origin", c.ID, "", ValidateOrigin(c.Input))
	}
	for _, c := range f.Messages {
		if browserOnly && !hasRole(c.Roles, "browser") {
			continue
		}
		b, err := encodeMessage(c)
		res("messages", c.ID, hex.EncodeToString(b), err)
	}
	for _, c := range f.Ed25519.PublicKey {
		var err error
		if b := unhex(t, c.Pub); len(b) != 32 || !strictPoint(b) {
			err = ErrPublicKey
		}
		res("public_key", c.ID, "", err)
	}
	for _, c := range f.Ed25519.Verify {
		var err error
		if !VerifyEd25519(unhex(t, c.Pub), unhex(t, c.Msg), unhex(t, c.Sig)) {
			err = fmt.Errorf("verify failed")
		}
		res("verify", c.ID, "", err)
	}
	for _, c := range f.SDP {
		fp, err := ParseSDPFingerprint(c.SDP)
		res("sdp", c.ID, hex.EncodeToString(fp[:]), err)
	}
	for _, c := range f.HumanFP {
		s, err := HumanFingerprint(unhex(t, c.Pub))
		res("human", c.ID, s, err)
	}
	for _, c := range f.PermitHash {
		h := PermitHash([]byte(c.Permit))
		res("permit_hash", c.ID, hex.EncodeToString(h[:]), nil)
	}
	for _, c := range f.X5t {
		var fp Fingerprint
		copy(fp[:], unhex(t, c.Fingerprint))
		res("x5t", c.ID, fp.X5tS256(), nil)
	}
	for _, c := range f.Offer {
		var fp Fingerprint
		var err error
		if c.KeyVersion > 0xffffffff {
			err = fmt.Errorf("key_version")
		} else {
			fp, err = VerifyOffer(OfferCheck{
				CPOrigin: c.CPOrigin, CID: c.CID, MachineID: c.MachineID, KeyVersion: uint32(c.KeyVersion),
				Permit: c.Permit, HostKey: c.HostKey, Proof: c.Proof, OfferSDP: c.OfferSDP,
			})
		}
		res("offer", c.ID, hex.EncodeToString(fp[:]), err)
	}
	if browserOnly {
		return m
	}
	for _, c := range f.EnrollmentKey {
		res("enrollment_key", c.ID, "", ValidatePublicKey(unhex(t, c.Pub)))
	}
	for _, c := range f.RequestHash {
		h := RequestHash(unhex(t, c.Hex))
		res("request_hash", c.ID, hex.EncodeToString(h[:]), nil)
	}
	return m
}

func hasRole(roles []string, r string) bool {
	for _, x := range roles {
		if x == r {
			return true
		}
	}
	return false
}

// encodeMessage builds a layout from vector fields. A field the Go type
// cannot hold (wrong length, u32 overflow) is an encoding failure, as it
// is in every implementation.
func encodeMessage(c messageCase) ([]byte, error) {
	str := func(k string) (string, error) {
		var s string
		return s, json.Unmarshal(c.Fields[k], &s)
	}
	f32 := func(k string) ([32]byte, error) {
		var out [32]byte
		s, err := str(k)
		if err != nil {
			return out, err
		}
		b, err := hex.DecodeString(s)
		if err != nil || len(b) != 32 {
			return out, fmt.Errorf("%s: need 32 bytes", k)
		}
		copy(out[:], b)
		return out, nil
	}
	u32 := func(k string) (uint32, error) {
		var n uint64
		if err := json.Unmarshal(c.Fields[k], &n); err != nil || n > 0xffffffff {
			return 0, fmt.Errorf("%s: not a u32", k)
		}
		return uint32(n), nil
	}
	var firstErr error
	must := func(err error) {
		if firstErr == nil {
			firstErr = err
		}
	}
	S := func(k string) string { s, err := str(k); must(err); return s }
	F := func(k string) [32]byte { b, err := f32(k); must(err); return b }
	U := func(k string) uint32 { n, err := u32(k); must(err); return n }

	var msg interface{ Encode() ([]byte, error) }
	switch c.Layout {
	case "M_confirm":
		msg = EnrollConfirm{
			CPOrigin: S("cp_origin"), EnrollmentID: S("enrollment_id"), DevicePub: F("device_pub"),
			EnrollChallenge: F("enroll_challenge"), Decision: S("decision"), TenantID: S("tenant_id"),
			OwnerUserID: S("owner_user_id"),
		}
	case "M_auth":
		tok, err := hex.DecodeString(S("continuity_token"))
		must(err)
		msg = EngineAuth{
			CPOrigin: S("cp_origin"), MachineID: S("machine_id"), KeyVersion: U("key_version"),
			Challenge: F("challenge"), ContinuityToken: tok,
		}
	case "M_host":
		msg = HostProof{
			CPOrigin: S("cp_origin"), CID: S("cid"), MachineID: S("machine_id"), KeyVersion: U("key_version"),
			PermitHash: F("permit_hash"), HostFingerprint: Fingerprint(F("host_fingerprint")),
		}
	default:
		return nil, fmt.Errorf("unknown layout %q", c.Layout)
	}
	if firstErr != nil {
		return nil, firstErr
	}
	return msg.Encode()
}

func loadIdentity(t testing.TB) *identityFile {
	var f identityFile
	readVectorFile(t, "identity-v1-vectors.json", &f)
	return &f
}

func TestIdentityVectors(t *testing.T) {
	f := loadIdentity(t)
	want := expectedIdentity(f)
	got := computeIdentity(t, f, false)
	if len(want) != len(got) {
		t.Fatalf("computed %d outcomes for %d vectors", len(got), len(want))
	}
	for _, k := range sortedKeys(want) {
		if got[k] != want[k] {
			t.Errorf("%s: got %+v, want %+v", k, got[k], want[k])
		}
	}
}

// TestMessageSignatures: each accepted layout's deterministic signature is
// the device key's, and verifies strictly.
func TestMessageSignatures(t *testing.T) {
	f := loadIdentity(t)
	priv := ed25519.NewKeyFromSeed(unhex(t, f.Keys.Device.Seed))
	pub := priv.Public().(ed25519.PublicKey)
	n := 0
	for _, c := range f.Messages {
		if !c.OK {
			continue
		}
		msg := unhex(t, c.Hex)
		if got := hex.EncodeToString(ed25519.Sign(priv, msg)); got != c.Signature {
			t.Errorf("%s: signature %s, want %s", c.ID, got, c.Signature)
		}
		if !VerifyEd25519(pub, msg, unhex(t, c.Signature)) {
			t.Errorf("%s: signature does not verify", c.ID)
		}
		n++
	}
	if n == 0 {
		t.Fatal("no accepted message vectors")
	}
}

// TestSmallOrderList: the y-values the browser module blocks are exactly
// those of the eight small-order points, as this package decides.
func TestSmallOrderList(t *testing.T) {
	f := loadIdentity(t)
	if len(f.Ed25519.SmallOrderY) != 5 {
		t.Fatalf("got %d small-order y values, want 5", len(f.Ed25519.SmallOrderY))
	}
	for _, y := range f.Ed25519.SmallOrderY {
		for _, sign := range []byte{0, 0x80} {
			b := unhex(t, y)
			b[31] |= sign
			if ValidatePublicKey(b) == nil {
				t.Errorf("%x accepted", b)
			}
		}
	}
}
