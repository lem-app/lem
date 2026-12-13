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

// Fuzz targets for every parser that reads attacker-controlled bytes: the
// SDP grammar (answer and offer from signaling), base64url (every binary
// JSON value), the strict JSON reader and claim parser (permit contents),
// the whole permit verifier (connection.request / operation.request) and
// the browser's offer check. Seeds are the committed vectors plus the
// literals below; `go test` runs them as regression cases, and
//
//	go test -run '^$' -fuzz '^FuzzX$' -fuzztime 60s ./internal/protocol
//
// explores further (in Docker, like every other test).

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"regexp"
	"strings"
	"testing"
	"unicode/utf8"
)

// sdpOracle is an independent statement of the fingerprint grammar with regular
// expressions, used to cross-check the hand-written parser.
var (
	sdpLineOracle = regexp.MustCompile(`^(?i:a=fingerprint:)(?i:sha-256) ((?:[0-9A-F]{2}:){31}[0-9A-F]{2}|(?:[0-9a-f]{2}:){31}[0-9a-f]{2})$`)
	sdpNotGraphic = regexp.MustCompile(`[^\x21-\x7e]`)
)

func sdpOracle(sdp string) (string, bool) {
	val := ""
	for _, line := range strings.Split(sdp, "\n") {
		line = strings.TrimSuffix(line, "\r")
		if strings.Contains(line, "\r") {
			return "", false
		}
		// Rule 2 on bytes: drop everything outside 0x21-0x7e (invalid UTF-8
		// too, hence the byte-wise replacement), then ASCII-lower.
		graphic := string(sdpNotGraphic.ReplaceAll([]byte(line), nil))
		if !strings.HasPrefix(strings.ToLower(graphic), "a=fingerprint") {
			continue
		}
		if !isASCII(line) {
			return "", false
		}
		m := sdpLineOracle.FindStringSubmatch(line)
		if m == nil {
			return "", false
		}
		v := strings.ToLower(strings.ReplaceAll(m[1], ":", ""))
		if val != "" && v != val {
			return "", false
		}
		val = v
	}
	return val, val != ""
}

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

func FuzzParseSDPFingerprint(f *testing.F) {
	for _, c := range loadIdentity(f).SDP {
		f.Add(c.SDP)
	}
	f.Add("a=fingerprint:sha-256 " + strings.Repeat("AA:", 31) + "AA")
	f.Fuzz(func(t *testing.T, sdp string) {
		fp, err := ParseSDPFingerprint(sdp)
		want, ok := sdpOracle(sdp)
		if (err == nil) != ok {
			t.Fatalf("parser ok=%v, oracle ok=%v for %q", err == nil, ok, sdp)
		}
		if ok && hexString(fp[:]) != want {
			t.Fatalf("parser %x, oracle %s", fp, want)
		}
	})
}

func hexString(b []byte) string {
	var sb strings.Builder
	for _, c := range b {
		sb.WriteString(hexByte(c))
	}
	return sb.String()
}

var b64Oracle = regexp.MustCompile(`^[A-Za-z0-9_-]*$`)

func FuzzDecodeBase64URL(f *testing.F) {
	for _, c := range loadIdentity(f).Base64URL {
		f.Add(c.Input)
	}
	f.Fuzz(func(t *testing.T, s string) {
		b, err := DecodeBase64URL(s)
		// Oracle: the alphabet, a possible length, and canonical re-encoding.
		want := b64Oracle.MatchString(s) && len(s)%4 != 1
		if want {
			dec, derr := base64.RawURLEncoding.DecodeString(s)
			want = derr == nil && base64.RawURLEncoding.EncodeToString(dec) == s
		}
		if (err == nil) != want {
			t.Fatalf("decoder ok=%v, oracle ok=%v for %q", err == nil, want, s)
		}
		if err == nil && EncodeBase64URL(b) != s {
			t.Fatalf("accepted a non-canonical encoding %q", s)
		}
	})
}

func FuzzStrictObject(f *testing.F) {
	for _, s := range []string{`{}`, `{"a":1}`, `{"a":1,"a":2}`, `{"a":{"b":[1,{"c":2}]}}`, `{"a":"a","a":1}`, `[]`, `{} {}`, `{"a":1}x`} {
		f.Add([]byte(s))
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		m, err := strictObject(b)
		if err != nil {
			return
		}
		if !utf8.Valid(b) || !json.Valid(b) {
			t.Fatalf("accepted invalid JSON %q", b)
		}
		// No duplicates: the member count equals the number of names at the
		// top level of the token stream.
		dec := json.NewDecoder(bytes.NewReader(b))
		var names int
		depth := 0
		expectName := false
		for {
			tok, err := dec.Token()
			if err != nil {
				break
			}
			if d, ok := tok.(json.Delim); ok {
				switch d {
				case '{', '[':
					depth++
					expectName = d == '{' && depth == 1
				case '}', ']':
					depth--
				}
				if depth == 1 && (d == '}' || d == ']') {
					expectName = true
				}
				continue
			}
			if depth == 1 {
				if expectName {
					names++
					expectName = false
				} else {
					expectName = true
				}
			}
		}
		if names != len(m) {
			t.Fatalf("%d names, %d members: a duplicate passed in %q", names, len(m), b)
		}
	})
}

func FuzzParseClaims(f *testing.F) {
	for _, c := range loadPermits(f).Connection {
		if c.Payload != "" {
			f.Add([]byte(c.Payload))
		}
	}
	f.Fuzz(func(t *testing.T, payload []byte) {
		if c, rerr := parseConnectionClaims(payload); rerr == nil {
			if err := c.validateClaims(); err != nil {
				t.Fatalf("parsed claims fail validation: %v", err)
			}
		}
		if c, rerr := parseOperationClaims(payload); rerr == nil {
			if err := c.validateClaims(); err != nil {
				t.Fatalf("parsed claims fail validation: %v", err)
			}
		}
	})
}

// FuzzVerifyPermit: arbitrary evidence through the whole host verifier.
// Strict base64url and strict Ed25519 make a token non-malleable, so the
// only evidence that may ever be accepted is a byte-identical copy of a
// vector the CP signed and the vectors accept.
func FuzzVerifyPermit(f *testing.F) {
	pf := loadPermits(f)
	accepted := map[string]bool{}
	for _, c := range pf.Connection {
		f.Add([]byte(c.Token), c.CID)
		if c.OK {
			accepted[c.Token+"\x00"+c.CID] = true
		}
	}
	f.Fuzz(func(t *testing.T, evidence []byte, cid string) {
		h := newTestHost(t, pf)
		if _, err := h.v.VerifyConnection(evidence, ConnBinding{CID: cid}); err == nil {
			if !accepted[string(evidence)+"\x00"+cid] {
				t.Fatalf("accepted evidence that is not a signed vector: %q", evidence)
			}
		} else if _, ok := err.(*RejectError); !ok {
			t.Fatalf("error is %T, not *RejectError", err)
		}
		var rh [32]byte
		if _, err := h.v.ForOperation(evidence, cid, rh); err == nil {
			t.Fatalf("operation accepted with a zero request hash: %q", evidence)
		}
	})
}

// FuzzVerifyOffer: the browser-side check over attacker-controlled SDP,
// proof and host key. Only the genuine proof may pass, and then only with
// the genuine fp_H.
func FuzzVerifyOffer(f *testing.F) {
	var base offerCase
	for _, c := range loadIdentity(f).Offer {
		f.Add(c.OfferSDP, c.Proof, c.HostKey)
		if c.ID == "offer-ok" {
			base = c
		}
	}
	f.Fuzz(func(t *testing.T, sdp, proof, hostKey string) {
		fp, err := VerifyOffer(OfferCheck{
			CPOrigin: base.CPOrigin, CID: base.CID, MachineID: base.MachineID, KeyVersion: uint32(base.KeyVersion),
			Permit: base.Permit, HostKey: hostKey, Proof: proof, OfferSDP: sdp,
		})
		if err != nil {
			return
		}
		if proof != base.Proof || hostKey != base.HostKey || hexString(fp[:]) != base.Fingerprint {
			t.Fatalf("accepted a forged offer: proof %q key %q fp %x", proof, hostKey, fp)
		}
	})
}
