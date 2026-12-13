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

// Command vectorgen writes the golden vectors:
//
//	protocol/identity-v1-vectors.json  encodings, M_* layouts, strict
//	                                   Ed25519, SDP grammar, fingerprints,
//	                                   the browser's offer check
//	protocol/permit-v1-vectors.json    permits, accept and reject
//	protocol/app-discover-v1-vectors.json
//	                                   app.discover sealed answers
//
// It uses fixed test keys only, so its output is byte-for-byte
// reproducible; main_test.go fails if the committed files differ from it.
//
// Expected values are built here independently of internal/protocol: the
// message bytes by hand concatenation, permits from raw JSON text, and every
// reject case labelled by intent. internal/protocol is imported only to
// sign the operation and connection permits that its signer must
// reproduce exactly (cases marked signed_by_go).
//
// Regenerate deliberately, inside Docker, never to make a red test green:
//
//	go run ./internal/protocol/vectorgen -out protocol
package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"filippo.io/edwards25519"
)

func main() {
	out := flag.String("out", "protocol", "directory to write the vector files into")
	flag.Parse()
	files, err := generate()
	if err != nil {
		log.Fatal(err)
	}
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if err := os.WriteFile(filepath.Join(*out, n), files[n], 0o644); err != nil {
			log.Fatal(err)
		}
		fmt.Println("wrote", filepath.Join(*out, n))
	}
}

// generate returns file name -> contents.
func generate() (map[string][]byte, error) {
	id, err := identityVectors()
	if err != nil {
		return nil, err
	}
	pv, err := permitVectors()
	if err != nil {
		return nil, err
	}
	files := map[string][]byte{}
	dv, err := discoverVectorFile()
	if err != nil {
		return nil, err
	}
	for name, v := range map[string]any{"identity-v1-vectors.json": id, "permit-v1-vectors.json": pv, "app-discover-v1-vectors.json": dv} {
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		enc.SetIndent("", "  ")
		if err := enc.Encode(v); err != nil {
			return nil, err
		}
		files[name] = buf.Bytes()
	}
	return files, nil
}

// ---------------------------------------------------------------------------
// Fixed keys and values.

type testKey struct {
	Seed string `json:"seed_hex"`
	Pub  string `json:"pub_hex"`
	priv ed25519.PrivateKey
}

func keyFromSeed(seed []byte) testKey {
	priv := ed25519.NewKeyFromSeed(seed)
	return testKey{Seed: hex.EncodeToString(seed), Pub: hex.EncodeToString(priv.Public().(ed25519.PublicKey)), priv: priv}
}

func (k testKey) pub() []byte { return k.priv.Public().(ed25519.PublicKey) }

func seedOf(label string) []byte { h := sha256.Sum256([]byte(label)); return h[:] }

var (
	// RFC 8032 §7.1 TEST 1, so the device key can be checked by eye.
	deviceKey     = keyFromSeed(mustHex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"))
	otherKey      = keyFromSeed(seedOf("lem test vectors: other key"))
	anchorKey     = keyFromSeed(seedOf("lem test vectors: permit anchor 2026-11"))
	prevAnchorKey = keyFromSeed(seedOf("lem test vectors: permit anchor 2026-10"))
)

const (
	cpOrigin   = "https://app.lem.example"
	machineID  = "m_01JDX5Q0Z8K3M4N5P6R7S8T9MC"
	otherMach  = "m_01JDX5Q0Z8K3M4N5P6R7S8T9MD"
	userID     = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AB"
	otherUser  = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AC"
	tenantID   = "t_01JDX5Q0Z8K3M4N5P6R7S8T9CD"
	otherTen   = "t_01JDX5Q0Z8K3M4N5P6R7S8T9CE"
	termID     = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW"
	appID      = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VX"
	missingTrm = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VY"
	anchorKid  = "cp-2026-11"
	prevKid    = "cp-2026-10"
	cpNow      = 1795800010
	epochMax   = 4
)

func randomID(label string) string { return b64(seedOf(label)[:16]) }

var (
	jti        = randomID("jti")
	cid        = randomID("cid")
	sid        = randomID("sid")
	revokedJTI = randomID("revoked jti")
	fpB        = sha256.Sum256([]byte("browser certificate DER (test)"))
	fpH        = sha256.Sum256([]byte("host certificate DER (test)"))
	fpOther    = sha256.Sum256([]byte("attacker certificate DER (test)"))
)

func mustHex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func hx(b []byte) string { return hex.EncodeToString(b) }

// ---------------------------------------------------------------------------
// Signed-layout primitives, written out independently of internal/protocol.

func dTag(s string) []byte { return append([]byte(s), 0) }

func str16(s string) []byte {
	b := binary.BigEndian.AppendUint16(nil, uint16(len(s)))
	return append(b, s...)
}

func u32(v uint32) []byte { return binary.BigEndian.AppendUint32(nil, v) }

func cat(parts ...[]byte) []byte { return bytes.Join(parts, nil) }

func sdpFP(f [32]byte, upper bool) string {
	parts := make([]string, 32)
	for i, b := range f {
		parts[i] = fmt.Sprintf("%02x", b)
		if upper {
			parts[i] = strings.ToUpper(parts[i])
		}
	}
	return strings.Join(parts, ":")
}

// ---------------------------------------------------------------------------
// identity-v1-vectors.json

type identityFile struct {
	Comment       string            `json:"$comment"`
	Version       int               `json:"version"`
	Roles         map[string]string `json:"roles"`
	Keys          map[string]any    `json:"keys"`
	Domain        []caseDomain      `json:"domain"`
	Str16         []caseIO          `json:"str16"`
	Base64URL     []caseIO          `json:"base64url"`
	Origin        []caseIO          `json:"origin"`
	Messages      []caseMessage     `json:"messages"`
	Ed25519       ed25519Section    `json:"ed25519"`
	SDP           []caseSDP         `json:"sdp_fingerprint"`
	HumanFP       []caseHuman       `json:"human_fingerprint"`
	PermitHash    []casePermitHash  `json:"permit_hash"`
	X5t           []caseX5t         `json:"x5t_s256"`
	Offer         []caseOffer       `json:"offer"`
	EnrollmentKey []caseKey         `json:"enrollment_key"`
	RequestHash   []caseRequestHash `json:"request_hash"`
	Normalization string            `json:"normalization"`
}

type caseDomain struct {
	ID  string `json:"id"`
	Tag string `json:"tag"`
	Hex string `json:"hex"`
}

// caseIO is a one-input case: ok with the output hex, or rejected.
type caseIO struct {
	ID    string `json:"id"`
	Input string `json:"input"`
	OK    bool   `json:"ok"`
	Hex   string `json:"hex,omitempty"`
	Note  string `json:"note,omitempty"`
}

type caseMessage struct {
	ID        string         `json:"id"`
	Layout    string         `json:"layout"`
	Roles     []string       `json:"roles"`
	Fields    map[string]any `json:"fields"`
	OK        bool           `json:"ok"`
	Hex       string         `json:"hex,omitempty"`
	Signer    string         `json:"signer,omitempty"`
	Signature string         `json:"signature_hex,omitempty"`
	Note      string         `json:"note,omitempty"`
}

type ed25519Section struct {
	SmallOrderY []string     `json:"small_order_y_hex"`
	PublicKey   []caseKey    `json:"public_key"`
	Verify      []caseVerify `json:"verify"`
}

type caseKey struct {
	ID   string `json:"id"`
	Pub  string `json:"pub_hex"`
	OK   bool   `json:"ok"`
	Note string `json:"note,omitempty"`
}

type caseVerify struct {
	ID   string `json:"id"`
	Pub  string `json:"pub_hex"`
	Msg  string `json:"msg_hex"`
	Sig  string `json:"sig_hex"`
	OK   bool   `json:"ok"`
	Note string `json:"note,omitempty"`
}

type caseSDP struct {
	ID          string `json:"id"`
	SDP         string `json:"sdp"`
	OK          bool   `json:"ok"`
	Fingerprint string `json:"fingerprint_hex,omitempty"`
	Note        string `json:"note,omitempty"`
}

type caseHuman struct {
	ID          string `json:"id"`
	Pub         string `json:"pub_hex"`
	Fingerprint string `json:"fingerprint"`
}

type casePermitHash struct {
	ID     string `json:"id"`
	Permit string `json:"permit"`
	Hash   string `json:"hash_hex"`
}

type caseX5t struct {
	ID          string `json:"id"`
	Fingerprint string `json:"fingerprint_hex"`
	X5t         string `json:"x5t#S256"`
}

type caseOffer struct {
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
	Fingerprint string `json:"fingerprint_hex,omitempty"`
	Note        string `json:"note,omitempty"`
}

func identityVectors() (*identityFile, error) {
	f := &identityFile{
		Comment: "Identity golden vectors, generated by internal/protocol/vectorgen from fixed test keys " +
			"and consumed by internal/protocol (Go) and internal/control/web/lem-protocol.js (browser). " +
			"Each message case lists the roles that implement it; a test must consume every case for its roles. " +
			"Regenerate deliberately, never to make a red test green.",
		Version: 1,
		Roles: map[string]string{
			"engine":  "Go, internal/protocol",
			"cp":      "Go, internal/protocol",
			"browser": "JavaScript, internal/control/web/lem-protocol.js (and Go, for agreement)",
		},
		Normalization: "Byte fields are lower-case hex. Strings are UTF-8 JSON strings; a case whose input is " +
			"not ASCII must be rejected by every implementation.",
	}
	f.Keys = map[string]any{
		"device": map[string]string{"seed_hex": deviceKey.Seed, "pub_hex": deviceKey.Pub, "note": "RFC 8032 §7.1 TEST 1"},
		"other":  map[string]string{"seed_hex": otherKey.Seed, "pub_hex": otherKey.Pub},
	}

	for _, t := range []string{"lem-enroll-confirm-v1", "lem-engine-auth-v1", "lem-connect-host-v1"} {
		f.Domain = append(f.Domain, caseDomain{ID: "domain-" + t, Tag: t, Hex: hx(dTag(t))})
	}

	ok16 := func(id, s string) caseIO { return caseIO{ID: id, Input: s, OK: true, Hex: hx(str16(s))} }
	bad := func(id, s, note string) caseIO { return caseIO{ID: id, Input: s, OK: false, Note: note} }
	f.Str16 = []caseIO{
		ok16("str16-one-char", "a"),
		ok16("str16-printable-edges", "!~"),
		ok16("str16-origin", cpOrigin),
		ok16("str16-255", strings.Repeat("x", 255)),
		bad("str16-empty", "", "length 0"),
		bad("str16-256", strings.Repeat("x", 256), "length 256"),
		bad("str16-space", "a b", "0x20 is outside 0x21-0x7e"),
		bad("str16-leading-space", " a", "0x20"),
		bad("str16-non-ascii", "caf\u00e9", "U+00E9 is not ASCII"),
		bad("str16-del", "a\u007f", "0x7f"),
		bad("str16-control", "a\u0001", "C0 control"),
		bad("str16-nul", "a\u0000", "NUL"),
		bad("str16-newline", "a\n", "LF"),
	}

	okB := func(id, s string, b []byte) caseIO { return caseIO{ID: id, Input: s, OK: true, Hex: hx(b)} }
	f.Base64URL = []caseIO{
		okB("b64-empty", "", nil),
		okB("b64-one-byte", "AA", []byte{0}),
		okB("b64-two-bytes", "AAE", []byte{0, 1}),
		okB("b64-three-bytes", "AAEC", []byte{0, 1, 2}),
		okB("b64-url-alphabet", "-_-_", []byte{0xfb, 0xff, 0xbf}),
		okB("b64-32-bytes", b64(fpB[:]), fpB[:]),
		bad("b64-padding", "AA==", "padding"),
		bad("b64-padding-one", "AAE=", "padding"),
		bad("b64-trailing-bits-1", "AB", "non-zero trailing bits"),
		bad("b64-trailing-bits-2", "AAF", "non-zero trailing bits"),
		bad("b64-bad-length", "A", "length 1 mod 4"),
		bad("b64-bad-length-5", "AAAAA", "length 1 mod 4"),
		bad("b64-std-plus", "a+b-", "'+' is the standard alphabet"),
		bad("b64-std-slash", "a/b-", "'/' is the standard alphabet"),
		bad("b64-newline", "AA\nAA", "LF (encoding/base64 ignores it unless refused)"),
		bad("b64-cr", "AA\rAA", "CR"),
		bad("b64-space", "AA AA", "space"),
		bad("b64-non-ascii", "AA\u00e9A", "non-ASCII"),
	}

	okO := func(id, s string) caseIO { return caseIO{ID: id, Input: s, OK: true} }
	f.Origin = []caseIO{
		okO("origin-plain", cpOrigin),
		okO("origin-port", "https://lem.example:8443"),
		okO("origin-ipv4", "https://192.0.2.1"),

		okO("origin-localhost", "https://localhost"),
		okO("origin-punycode", "https://xn--bcher-kva.example"),
		bad("origin-trailing-slash", cpOrigin+"/", "path"),
		bad("origin-http", "http://app.lem.example", "https only"),
		bad("origin-upper-host", "https://App.lem.example", "not the lower-case serialization"),
		bad("origin-upper-scheme", "HTTPS://app.lem.example", "not the lower-case serialization"),
		bad("origin-default-port", "https://app.lem.example:443", "serialization omits :443"),
		bad("origin-port-zero", "https://app.lem.example:0", "port 0"),
		bad("origin-port-big", "https://app.lem.example:65536", "port > 65535"),
		bad("origin-port-leading-zero", "https://app.lem.example:0443", "not canonical"),
		bad("origin-path", cpOrigin+"/x", "path"),
		bad("origin-query", cpOrigin+"?x", "query"),
		bad("origin-userinfo", "https://u@app.lem.example", "userinfo"),
		bad("origin-empty-host", "https://", "no host"),
		bad("origin-dot-end", "https://app.lem.example.", "trailing dot"),
		bad("origin-unicode", "https://b\u00fccher.example", "not ASCII"),
		bad("origin-ipv6", "https://[2001:db8::1]:8443", "IPv6 literals are not accepted"),
		bad("origin-ipv6-junk", "https://[:::]", "IPv6 literals are not accepted"),
		bad("origin-label-64", "https://"+strings.Repeat("a", 64)+".example", "label over 63 characters"),
		okO("origin-label-63", "https://"+strings.Repeat("a", 63)+".example"),
	}

	if err := messageVectors(f); err != nil {
		return nil, err
	}
	if err := ed25519Vectors(f); err != nil {
		return nil, err
	}
	sdpVectors(f)
	for _, k := range []struct {
		id string
		k  testKey
	}{{"human-device", deviceKey}, {"human-other", otherKey}} {
		f.HumanFP = append(f.HumanFP, caseHuman{ID: k.id, Pub: k.k.Pub, Fingerprint: humanFP(k.k.pub())})
	}
	conn := baseConnToken()
	f.PermitHash = []casePermitHash{
		{ID: "permit-hash-connection", Permit: conn, Hash: hx(sha(conn))},
		{ID: "permit-hash-abc", Permit: "a.b.c", Hash: hx(sha("a.b.c"))},
	}
	f.X5t = []caseX5t{
		{ID: "x5t-browser", Fingerprint: hx(fpB[:]), X5t: b64(fpB[:])},
		{ID: "x5t-host", Fingerprint: hx(fpH[:]), X5t: b64(fpH[:])},
	}
	offerVectors(f, conn)
	requestHashVectors(f)
	return f, nil
}

type caseRequestHash struct {
	ID      string   `json:"id"`
	Roles   []string `json:"roles"`
	Request string   `json:"request"`
	Hex     string   `json:"request_hex"`
	Hash    string   `json:"hash_hex"`
	Note    string   `json:"note,omitempty"`
}

// requestHashVectors: rqh = SHA-256(D("lem-op-request-v1") ‖ raw bytes).
// No canonical form: whitespace, member order and escapes all change it.
func requestHashVectors(f *identityFile) {
	rh := func(id, doc, note string) caseRequestHash {
		h := sha256.Sum256(cat(dTag("lem-op-request-v1"), []byte(doc)))
		return caseRequestHash{ID: id, Roles: []string{"engine", "cp"}, Request: doc, Hex: hx([]byte(doc)), Hash: hx(h[:]), Note: note}
	}
	base := `{"key":"opkey-terminal.create","kind":"terminal.create","target":{"kind":"machine","id":"` + machineID + `"},"args":{"label":"build","cols":80,"rows":24}}`
	f.RequestHash = []caseRequestHash{
		rh("rqh-terminal-create", base, ""),
		rh("rqh-whitespace", strings.Replace(base, `"kind":"terminal.create",`, `"kind": "terminal.create",`, 1),
			"one space more than rqh-terminal-create: a different hash"),
		rh("rqh-member-order", `{"kind":"terminal.create","key":"opkey-terminal.create","target":{"kind":"machine","id":"`+machineID+`"},"args":{"label":"build","cols":80,"rows":24}}`,
			"same members, other order: a different hash"),
		rh("rqh-non-ascii-label", strings.Replace(base, `"build"`, "\"caf\u00e9 \u2603\"", 1), "UTF-8 label, hashed as its bytes"),
		rh("rqh-escaped-label", strings.Replace(base, `"build"`, `"caf\u00e9 \u2603"`, 1),
			"the same label written with JSON escapes: a different hash"),
		rh("rqh-empty", "", "the empty document still hashes (and the engine refuses it as too short)"),
	}
}

func sha(s string) []byte { h := sha256.Sum256([]byte(s)); return h[:] }

func humanFP(pub []byte) string {
	h := sha256.Sum256(pub)
	s := base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(h[:])[:20]
	return s[0:4] + "-" + s[4:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20]
}

func messageVectors(f *identityFile) error {
	devPub := deviceKey.pub()
	enrollChallenge := sha256.Sum256([]byte("enroll challenge (test)"))
	authChallenge := sha256.Sum256([]byte("auth challenge (test)"))
	continuity := seedOf("continuity token (test)")
	permitHash := sha256.Sum256([]byte(baseConnToken()))
	enrollmentID := "enr_01JDX5Q0Z8K3M4N5P6R7S8T9EN"

	sign := func(m []byte) string { return hx(ed25519.Sign(deviceKey.priv, m)) }
	engineCP := []string{"engine", "cp"}
	engineBrowser := []string{"engine", "browser"}

	confirm := func(id, decision, tenant, owner string) caseMessage {
		fields := map[string]any{
			"cp_origin": cpOrigin, "enrollment_id": enrollmentID, "device_pub": hx(devPub),
			"enroll_challenge": hx(enrollChallenge[:]), "decision": decision,
			"tenant_id": tenant, "owner_user_id": owner,
		}
		m := cat(dTag("lem-enroll-confirm-v1"), str16(cpOrigin), str16(enrollmentID), devPub,
			enrollChallenge[:], str16(decision), str16(tenant), str16(owner))
		return caseMessage{ID: id, Layout: "M_confirm", Roles: engineCP, Fields: fields, OK: true,
			Hex: hx(m), Signer: "device", Signature: sign(m)}
	}
	auth := func(id string, kv uint32, token []byte) caseMessage {
		fields := map[string]any{
			"cp_origin": cpOrigin, "machine_id": machineID, "key_version": kv,
			"challenge": hx(authChallenge[:]), "continuity_token": hx(token),
		}
		th := sha256.Sum256(token)
		m := cat(dTag("lem-engine-auth-v1"), str16(cpOrigin), str16(machineID), u32(kv), authChallenge[:], th[:])
		return caseMessage{ID: id, Layout: "M_auth", Roles: engineCP, Fields: fields, OK: true,
			Hex: hx(m), Signer: "device", Signature: sign(m)}
	}
	host := func(id, origin, c string, kv uint32, fp [32]byte) caseMessage {
		fields := map[string]any{
			"cp_origin": origin, "cid": c, "machine_id": machineID, "key_version": kv,
			"permit_hash": hx(permitHash[:]), "host_fingerprint": hx(fp[:]),
		}
		m := cat(dTag("lem-connect-host-v1"), str16(origin), str16(c), str16(machineID), u32(kv),
			permitHash[:], []byte{0x01}, fp[:])
		return caseMessage{ID: id, Layout: "M_host", Roles: engineBrowser, Fields: fields, OK: true,
			Hex: hx(m), Signer: "device", Signature: sign(m)}
	}
	rejectCase := func(base caseMessage, id, field string, value any, note string) caseMessage {
		fields := map[string]any{}
		for k, v := range base.Fields {
			fields[k] = v
		}
		fields[field] = value
		return caseMessage{ID: id, Layout: base.Layout, Roles: base.Roles, Fields: fields, OK: false, Note: note}
	}

	c := confirm("m-confirm-accept", "accept", tenantID, userID)
	a := auth("m-auth", 1, continuity)
	h := host("m-host", cpOrigin, cid, 1, fpH)
	f.Messages = []caseMessage{
		c,
		confirm("m-confirm-reject", "reject", tenantID, userID),
		a,
		auth("m-auth-no-token", 1, nil),
		auth("m-auth-max-key-version", 0xffffffff, continuity),
		h,
		host("m-host-port-origin", "https://lem.example:8443", cid, 7, fpH),
		rejectCase(c, "m-confirm-bad-decision", "decision", "maybe", "decision is accept or reject"),
		rejectCase(c, "m-confirm-decision-case", "decision", "Accept", "decision is case-sensitive"),
		rejectCase(c, "m-confirm-empty-tenant", "tenant_id", "", "str16 length 0"),
		rejectCase(c, "m-confirm-owner-space", "owner_user_id", "u 1", "str16 space"),
		rejectCase(c, "m-confirm-short-pub", "device_pub", hx(devPub[:31]), "F32 needs 32 bytes"),
		rejectCase(a, "m-auth-key-version-0", "key_version", 0, "key_version starts at 1"),
		rejectCase(a, "m-auth-machine-non-ascii", "machine_id", "m_\u00e9", "str16 non-ASCII"),
		rejectCase(a, "m-auth-short-challenge", "challenge", hx(authChallenge[:16]), "F32 needs 32 bytes"),
		rejectCase(h, "m-host-origin-slash", "cp_origin", cpOrigin+"/", "origin has no trailing slash"),
		rejectCase(h, "m-host-origin-http", "cp_origin", "http://app.lem.example", "https only"),
		rejectCase(h, "m-host-cid-256", "cid", strings.Repeat("c", 256), "str16 length 256"),
		rejectCase(h, "m-host-cid-empty", "cid", "", "str16 length 0"),
		rejectCase(h, "m-host-cid-space", "cid", "c d", "str16 space"),
		rejectCase(h, "m-host-key-version-0", "key_version", 0, "key_version starts at 1"),
		rejectCase(h, "m-host-key-version-2^32", "key_version", uint64(1)<<32, "u32 overflow"),
		rejectCase(h, "m-host-short-fp", "host_fingerprint", hx(fpH[:31]), "fp needs 32 bytes"),
		rejectCase(h, "m-host-short-permit-hash", "permit_hash", hx(permitHash[:31]), "F32 needs 32 bytes"),
	}
	return nil
}

// ---------------------------------------------------------------------------
// Strict Ed25519.

var groupOrder = mustHex("edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010") // L, little-endian

func addLE(a, b []byte) []byte {
	out := make([]byte, 32)
	carry := 0
	for i := 0; i < 32; i++ {
		s := int(a[i]) + int(b[i]) + carry
		out[i] = byte(s)
		carry = s >> 8
	}
	return out
}

// torsion returns the eight points of small order, found as [L]P for
// points P until one of order exactly 8 appears.
func torsion() ([]*edwards25519.Point, error) {
	minusOne := edwards25519.NewScalar().Subtract(edwards25519.NewScalar(), scalarOne())
	id := edwards25519.NewIdentityPoint()
	for ctr := 0; ctr < 1000; ctr++ {
		enc := sha256.Sum256([]byte(fmt.Sprintf("point %d", ctr)))
		enc[31] &= 0x7f
		p, err := new(edwards25519.Point).SetBytes(enc[:])
		if err != nil {
			continue
		}
		q := new(edwards25519.Point).ScalarMult(minusOne, p) // [L-1]P
		q.Add(q, p)                                          // [L]P: the torsion component, times 5
		q4 := new(edwards25519.Point).Add(q, q)
		q4.Add(q4, q4)
		if q4.Equal(id) == 1 {
			continue // order < 8
		}
		pts := []*edwards25519.Point{edwards25519.NewIdentityPoint()}
		for i := 1; i < 8; i++ {
			pts = append(pts, new(edwards25519.Point).Add(pts[i-1], q))
		}
		return pts, nil
	}
	return nil, fmt.Errorf("no order-8 point found")
}

func scalarOne() *edwards25519.Scalar {
	b := make([]byte, 32)
	b[0] = 1
	s, err := edwards25519.NewScalar().SetCanonicalBytes(b)
	if err != nil {
		panic(err)
	}
	return s
}

func ed25519Vectors(f *identityFile) error {
	pts, err := torsion()
	if err != nil {
		return err
	}
	ySet := map[string]bool{}
	for _, p := range pts {
		e := p.Bytes()
		e[31] &= 0x7f
		ySet[hx(e)] = true
	}
	for y := range ySet {
		f.Ed25519.SmallOrderY = append(f.Ed25519.SmallOrderY, y)
	}
	sort.Strings(f.Ed25519.SmallOrderY)
	if len(f.Ed25519.SmallOrderY) != 5 {
		return fmt.Errorf("expected 5 small-order y values, got %d", len(f.Ed25519.SmallOrderY))
	}

	keys := []caseKey{
		{ID: "key-device", Pub: deviceKey.Pub, OK: true},
		{ID: "key-other", Pub: otherKey.Pub, OK: true},
		{ID: "key-anchor", Pub: anchorKey.Pub, OK: true},
	}
	for i, p := range pts {
		e := p.Bytes()
		keys = append(keys, caseKey{ID: fmt.Sprintf("key-small-order-%d", i), Pub: hx(e), OK: false, Note: "small order"})
		e[31] ^= 0x80
		keys = append(keys, caseKey{ID: fmt.Sprintf("key-small-order-%d-sign-flipped", i), Pub: hx(e), OK: false,
			Note: "small order, other sign bit (invalid encoding when x = 0)"})
	}
	// Non-canonical encodings: y + p for y < 19. For y = 1 this is the
	// identity again; also find a y < 19 on the curve of large order.
	p := mustHex("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f")
	for y := 0; y < 19; y++ {
		yb := make([]byte, 32)
		yb[0] = byte(y)
		pt, err := new(edwards25519.Point).SetBytes(yb)
		if err != nil {
			continue
		}
		nc := addLE(yb, p)
		small := new(edwards25519.Point).MultByCofactor(pt).Equal(edwards25519.NewIdentityPoint()) == 1
		keys = append(keys, caseKey{ID: fmt.Sprintf("key-non-canonical-y-%d-plus-p", y), Pub: hx(nc), OK: false,
			Note: fmt.Sprintf("non-canonical encoding (y = %d + p), small order: %v", y, small)})
	}
	// A y that is not on the curve.
	var offCurve []byte
	for y := 2; y < 1000; y++ {
		yb := make([]byte, 32)
		binary.LittleEndian.PutUint16(yb, uint16(y))
		if _, err := new(edwards25519.Point).SetBytes(yb); err != nil {
			offCurve = yb
			break
		}
	}
	// A mixed-order point: the device key plus an order-8 torsion point. It
	// is a strict point (not of small order), but not of prime order.
	devPt, err := new(edwards25519.Point).SetBytes(deviceKey.pub())
	if err != nil {
		return err
	}
	mixed := new(edwards25519.Point).Add(devPt, pts[1]).Bytes()
	keys = append(keys,
		caseKey{ID: "key-off-curve", Pub: hx(offCurve), OK: false, Note: "y has no x on the curve"},
		caseKey{ID: "key-mixed-order", Pub: hx(mixed), OK: true,
			Note: "a strict point; admitting it as a key is refused (enrollment_key) because its order is not L"})
	f.Ed25519.PublicKey = keys

	// Admission of a key (enrollment, anchors): strict point and prime order.
	f.EnrollmentKey = []caseKey{
		{ID: "enroll-device", Pub: deviceKey.Pub, OK: true},
		{ID: "enroll-anchor", Pub: anchorKey.Pub, OK: true},
		{ID: "enroll-mixed-order", Pub: hx(mixed), OK: false, Note: "order 8L: refused at enrollment and as an anchor"},
		{ID: "enroll-small-order", Pub: hx(pts[1].Bytes()), OK: false, Note: "order 8"},
		{ID: "enroll-identity", Pub: hx(edwards25519.NewIdentityPoint().Bytes()), OK: false},
		{ID: "enroll-off-curve", Pub: hx(offCurve), OK: false},
		{ID: "enroll-short", Pub: deviceKey.Pub[:62], OK: false, Note: "31 bytes"},
	}

	// Verification cases.
	msg := mustHex(f.Messages[5].Hex) // m-host
	if f.Messages[5].ID != "m-host" {
		return fmt.Errorf("message order changed")
	}
	sig := ed25519.Sign(deviceKey.priv, msg)
	flipped := bytes.Clone(msg)
	flipped[len(flipped)-1] ^= 1
	sPlusL := cat(sig[:32], addLE(sig[32:], groupOrder))

	// Identity key with R = B, S = 1: [1]B = R + [k]·identity for every
	// message, so crypto/ed25519.Verify accepts it.
	identity := edwards25519.NewIdentityPoint().Bytes()
	forgery := cat(edwards25519.NewGeneratorPoint().Bytes(), scalarOne().Bytes())

	// R = identity, S = k·a: valid under the cofactorless equation for the
	// real device key, rejected because R has small order.
	h := sha512.Sum512(deviceKey.priv.Seed())
	a, err := edwards25519.NewScalar().SetBytesWithClamping(h[:32])
	if err != nil {
		return err
	}
	kh := sha512.New()
	kh.Write(identity)
	kh.Write(deviceKey.pub())
	kh.Write(msg)
	k, err := edwards25519.NewScalar().SetUniformBytes(kh.Sum(nil))
	if err != nil {
		return err
	}
	smallR := cat(identity, edwards25519.NewScalar().Multiply(k, a).Bytes())
	if !ed25519.Verify(deviceKey.pub(), msg, smallR) || !ed25519.Verify(identity, msg, forgery) {
		return fmt.Errorf("constructed signatures do not pass cofactorless verification")
	}

	v := func(id string, pub, m, s []byte, ok bool, note string) caseVerify {
		return caseVerify{ID: id, Pub: hx(pub), Msg: hx(m), Sig: hx(s), OK: ok, Note: note}
	}
	f.Ed25519.Verify = []caseVerify{
		v("verify-ok", deviceKey.pub(), msg, sig, true, "the m-host signature"),
		v("verify-wrong-message", deviceKey.pub(), flipped, sig, false, "last byte flipped"),
		v("verify-wrong-key", otherKey.pub(), msg, sig, false, ""),
		v("verify-non-canonical-s", deviceKey.pub(), msg, sPlusL, false, "S + L"),
		v("verify-small-order-key-forgery", identity, msg, forgery, false,
			"identity key, R = B, S = 1: crypto/ed25519.Verify accepts this for any message"),
		v("verify-small-order-r", deviceKey.pub(), msg, smallR, false,
			"R = identity, S = k*a: passes the cofactorless equation; refused because R has small order"),
		v("verify-off-curve-key", offCurve, msg, sig, false, "public key y has no x"),
		v("verify-short-signature", deviceKey.pub(), msg, sig[:63], false, "63 bytes"),
		v("verify-short-key", deviceKey.pub()[:31], msg, sig, false, "31 bytes"),
		v("verify-empty-message-ok", deviceKey.pub(), nil, ed25519.Sign(deviceKey.priv, nil), true, "RFC 8032 TEST 1"),
	}
	return nil
}

// ---------------------------------------------------------------------------
// SDP fingerprint grammar.

func sdpVectors(f *identityFile) {
	up := sdpFP(fpB, true)
	low := sdpFP(fpB, false)
	other := sdpFP(fpOther, true)
	line := "a=fingerprint:sha-256 " + up
	sess := func(fpLines ...string) string {
		s := "v=0\no=- 4611731400430051336 2 IN IP4 127.0.0.1\ns=-\nt=0 0\na=group:BUNDLE 0\n"
		for _, l := range fpLines {
			s += l + "\n"
		}
		return s + "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\nc=IN IP4 0.0.0.0\na=mid:0\na=setup:actpass\na=sctp-port:5000\n"
	}
	media := func(fpLines ...string) string {
		s := "v=0\no=- 4611731400430051336 2 IN IP4 127.0.0.1\ns=-\nt=0 0\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\nc=IN IP4 0.0.0.0\na=mid:0\n"
		for _, l := range fpLines {
			s += l + "\n"
		}
		return s + "a=setup:actpass\n"
	}
	okC := func(id, sdp, note string) caseSDP {
		return caseSDP{ID: id, SDP: sdp, OK: true, Fingerprint: hx(fpB[:]), Note: note}
	}
	badC := func(id, sdp, note string) caseSDP { return caseSDP{ID: id, SDP: sdp, OK: false, Note: note} }
	// mixed-case hex: upper except the first byte's letters.
	mixed := strings.ToLower(up[:2]) + up[2:]
	if mixed == up {
		mixed = up[:len(up)-1] + strings.ToLower(up[len(up)-1:])
	}
	f.SDP = []caseSDP{
		okC("sdp-session-lf", sess(line), "session-level line, LF"),
		okC("sdp-session-crlf", strings.ReplaceAll(sess(line), "\n", "\r\n"), "CRLF"),
		okC("sdp-media-level", media(line), "media-level line"),
		okC("sdp-session-and-media-same", sess(line)+line+"\n", "two lines, one value"),
		okC("sdp-lower-hex", sess("a=fingerprint:sha-256 "+low), "lower-case hex"),
		okC("sdp-upper-and-lower-lines-same-value", sess(line, "a=fingerprint:sha-256 "+low), "same bytes in two cases"),
		okC("sdp-hash-upper", sess("a=fingerprint:SHA-256 "+up), "hash name case-insensitive"),
		okC("sdp-prefix-upper", sess("A=FINGERPRINT:sha-256 "+up), "prefix case-insensitive"),
		okC("sdp-no-final-newline", strings.TrimSuffix(sess(line), "\n"), ""),
		okC("sdp-fingerprint-text-in-other-attribute", sess(line, "a=x-note:a=fingerprint:sha-256 "+other),
			"only a line that normalises to a=fingerprint... is fingerprint-like"),
		okC("sdp-space-elsewhere-in-other-lines", sess(line, "a=ice-options: trickle"), "whitespace in other attributes is not our concern"),
		badC("sdp-lookalike-leading-space", sess(line, " a=fingerprint:sha-256 "+other), "some parsers trim the line"),
		badC("sdp-lookalike-leading-tab", sess(line, "\ta=fingerprint:sha-256 "+other), "a lookalike fingerprint line"),
		badC("sdp-lookalike-space-before-equals", sess(line, "a =fingerprint:sha-256 "+other), "a lookalike fingerprint line"),
		badC("sdp-lookalike-space-after-equals", sess(line, "a= fingerprint:sha-256 "+other), "a lookalike fingerprint line"),
		badC("sdp-lookalike-space-before-colon", sess(line, "a=fingerprint :sha-256 "+other), "a lookalike fingerprint line"),
		badC("sdp-lookalike-upper-space", sess(line, "A=FINGERPRINT :sha-256 "+other), "a lookalike fingerprint line"),
		badC("sdp-lookalike-nbsp", sess(line, "\u00a0a=fingerprint:sha-256 "+other), "Unicode whitespace in front"),
		badC("sdp-lookalike-vt", sess(line, "\u000ba=fingerprint:sha-256 "+other), "vertical tab in front"),
		badC("sdp-lookalike-same-value", sess(line, " a=fingerprint:sha-256 "+up), "a lookalike rejects even with the genuine value"),
		badC("sdp-bare-cr-in-line", sess(line, "a=setup:actpass\ra=fingerprint:sha-256 "+other), "a CR inside a line"),
		badC("sdp-bare-cr-other-line", sess(line, "a=mid:0\rx"), "any CR that does not end a line"),
		badC("sdp-two-values", sess(line, "a=fingerprint:sha-256 "+other), "two distinct values"),
		badC("sdp-two-values-session-media", sess(line)+"a=fingerprint:sha-256 "+other+"\n", "session vs media"),
		badC("sdp-mixed-algorithm", sess(line, "a=fingerprint:sha-384 "+strings.Repeat("AB:", 47)+"AB"), "extra sha-384 line"),
		badC("sdp-sha1-only", sess("a=fingerprint:sha-1 "+strings.Repeat("AB:", 19)+"AB"), "sha-1 only"),
		badC("sdp-none", sess(), "no fingerprint line"),
		badC("sdp-empty", "", "empty"),
		badC("sdp-bad-hex-digit", sess("a=fingerprint:sha-256 G"+up[1:]), "G is not hex"),
		badC("sdp-short", sess("a=fingerprint:sha-256 "+up[:len(up)-3]), "31 bytes"),
		badC("sdp-long", sess("a=fingerprint:sha-256 "+up+":AB"), "33 bytes"),
		badC("sdp-no-colons", sess("a=fingerprint:sha-256 "+strings.ReplaceAll(up, ":", "")), "no separators"),
		badC("sdp-dash-separator", sess("a=fingerprint:sha-256 "+strings.ReplaceAll(up, ":", "-")), "wrong separator"),
		badC("sdp-single-digit-byte", sess("a=fingerprint:sha-256 A:"+up[3:]+":A"), "single-digit byte"),
		badC("sdp-mixed-case-hex", sess("a=fingerprint:sha-256 "+mixed), "hex neither all upper nor all lower"),
		badC("sdp-trailing-space", sess(line+" "), "trailing whitespace"),
		badC("sdp-trailing-tab", sess(line+"\t"), "trailing tab"),
		badC("sdp-double-space", sess("a=fingerprint:sha-256  "+up), "two spaces"),
		badC("sdp-tab-separator", sess("a=fingerprint:sha-256\t"+up), "tab"),
		badC("sdp-space-after-colon", sess("a=fingerprint: sha-256 "+up), "space after the prefix"),
		badC("sdp-two-crs", strings.ReplaceAll(sess(line), "\n", "\r\r\n"), "only one trailing CR is stripped"),
		badC("sdp-cr-only-separators", strings.ReplaceAll(sess(line), "\n", "\r"), "CR alone is not a line separator, so the SDP is one line and has no fingerprint line"),
		badC("sdp-long-s-hash", sess("a=fingerprint:\u017fha-256 "+up), "U+017F folds to s under Unicode folding, not under ASCII"),
		badC("sdp-sha256-no-dash", sess("a=fingerprint:sha256 "+up), "hash name is sha-256"),
		badC("sdp-valid-then-garbage-line", sess(line, "a=fingerprint:"), "an empty fingerprint line"),
	}
}

// ---------------------------------------------------------------------------
// The browser's offer check.

func offerVectors(f *identityFile, permit string) {
	ph := sha256.Sum256([]byte(permit))
	mhost := func(c string, kv uint32, ph [32]byte, fp [32]byte) []byte {
		return cat(dTag("lem-connect-host-v1"), str16(cpOrigin), str16(c), str16(machineID), u32(kv), ph[:], []byte{0x01}, fp[:])
	}
	offer := func(fps ...[32]byte) string {
		s := "v=0\no=- 1 2 IN IP4 127.0.0.1\ns=-\nt=0 0\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\nc=IN IP4 0.0.0.0\na=mid:0\n"
		for _, fp := range fps {
			s += "a=fingerprint:sha-256 " + sdpFP(fp, true) + "\n"
		}
		return s + "a=setup:actpass\n"
	}
	good := ed25519.Sign(deviceKey.priv, mhost(cid, 1, ph, fpH))
	base := caseOffer{
		CPOrigin: cpOrigin, CID: cid, MachineID: machineID, KeyVersion: 1, Permit: permit,
		HostKey: b64(deviceKey.pub()), Proof: b64(good), OfferSDP: offer(fpH),
	}
	mk := func(id string, ok bool, note string, mut func(*caseOffer)) caseOffer {
		c := base
		c.ID, c.OK, c.Note = id, ok, note
		if mut != nil {
			mut(&c)
		}
		if c.OK {
			c.Fingerprint = hx(fpH[:])
		}
		return c
	}
	identity := edwards25519.NewIdentityPoint().Bytes()
	forgery := cat(edwards25519.NewGeneratorPoint().Bytes(), scalarOne().Bytes())
	f.Offer = []caseOffer{
		mk("offer-ok", true, "", nil),
		mk("offer-fp-substituted", false, "signaling replaced fp_H", func(c *caseOffer) { c.OfferSDP = offer(fpOther) }),
		mk("offer-two-fingerprints", false, "genuine and substituted fp_H", func(c *caseOffer) { c.OfferSDP = offer(fpH, fpOther) }),
		mk("offer-wrong-cid", false, "the tab's own cid differs", func(c *caseOffer) { c.CID = randomID("other cid") }),
		mk("offer-wrong-key-version", false, "host_key.key_version differs", func(c *caseOffer) { c.KeyVersion = 2 }),
		mk("offer-wrong-machine", false, "", func(c *caseOffer) { c.MachineID = otherMach }),
		mk("offer-wrong-origin", false, "", func(c *caseOffer) { c.CPOrigin = "https://evil.example" }),
		mk("offer-other-permit", false, "permit differs by one character", func(c *caseOffer) {
			c.Permit = c.Permit[:len(c.Permit)-1] + map[bool]string{true: "B", false: "A"}[strings.HasSuffix(c.Permit, "A")]
		}),
		mk("offer-proof-by-other-key", false, "another enrolled host", func(c *caseOffer) {
			c.Proof = b64(ed25519.Sign(otherKey.priv, mhost(cid, 1, ph, fpH)))
		}),
		mk("offer-proof-padded", false, "base64url with padding", func(c *caseOffer) { c.Proof += "==" }),
		mk("offer-proof-non-canonical-s", false, "S + L", func(c *caseOffer) {
			c.Proof = b64(cat(good[:32], addLE(good[32:], groupOrder)))
		}),
		mk("offer-small-order-host-key", false, "identity host key with a universal forgery", func(c *caseOffer) {
			c.HostKey, c.Proof = b64(identity), b64(forgery)
		}),
		mk("offer-permit-not-compact", false, "", func(c *caseOffer) { c.Permit = "not a permit" }),
		mk("offer-bad-origin", false, "trailing slash", func(c *caseOffer) { c.CPOrigin = cpOrigin + "/" }),
	}
	// A lookalike line carrying an attacker's fingerprint
	// rides along with a genuine HP. Every one must reject.
	evil := sdpFP(fpOther, true)
	for _, l := range []struct{ id, line string }{
		{"leading-space", " a=fingerprint:sha-256 " + evil},
		{"leading-tab", "\ta=fingerprint:sha-256 " + evil},
		{"space-before-colon", "a=fingerprint :sha-256 " + evil},
		{"space-before-equals", "a =fingerprint:sha-256 " + evil},
		{"bare-cr", "a=setup:actpass\ra=fingerprint:sha-256 " + evil},
	} {
		l := l
		f.Offer = append(f.Offer, mk("offer-lookalike-"+l.id, false, "genuine HP, lookalike fingerprint line added",
			func(c *caseOffer) { c.OfferSDP = strings.Replace(c.OfferSDP, "a=setup:actpass\n", l.line+"\n", 1) }))
	}
}

// ---------------------------------------------------------------------------
// permit-v1-vectors.json

// obj is an ordered JSON object of raw member values; it can hold
// duplicates and wrong types on purpose.
type obj []kv

// kv is one member. A k that starts with a double quote is already JSON
// text, which is how escaped member names are written.
type kv struct{ k, v string }

func q(s string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		panic(err)
	}
	return strings.TrimSuffix(buf.String(), "\n")
}

func (o obj) String() string {
	parts := make([]string, len(o))
	for i, m := range o {
		k := q(m.k)
		if strings.HasPrefix(m.k, `"`) {
			k = m.k
		}
		parts[i] = k + ":" + m.v
	}
	return "{" + strings.Join(parts, ",") + "}"
}

func (o obj) set(k, v string) obj {
	out := append(obj(nil), o...)
	for i := range out {
		if out[i].k == k {
			out[i].v = v
			return out
		}
	}
	return append(out, kv{k: k, v: v})
}

func (o obj) del(k string) obj {
	var out obj
	for _, m := range o {
		if m.k != k {
			out = append(out, m)
		}
	}
	return out
}

func (o obj) add(k, v string) obj { return append(append(obj(nil), o...), kv{k: k, v: v}) }

// addRawKey appends a member whose name is given as JSON text.
func (o obj) addRawKey(k, v string) obj {
	if !strings.HasPrefix(k, `"`) {
		panic("addRawKey needs a JSON string")
	}
	return append(append(obj(nil), o...), kv{k: k, v: v})
}

func n(i int64) string { return fmt.Sprint(i) }

const iat = cpNow - 10

// connClaims is the valid connection permit, in the member order
// encoding/json gives protocol.ConnectionClaims, so the Go signer must
// reproduce the token exactly.
func connClaims() obj {
	return obj{
		{"iss", q(cpOrigin)}, {"aud", q("lem:machine:" + machineID)}, {"sub", q(userID)}, {"ten", q(tenantID)},
		{"jti", q(jti)}, {"iat", n(iat)}, {"nbf", n(iat)}, {"exp", n(iat + 60)}, {"pev", n(epochMax)},
		{"mkv", "1"}, {"res", q(termID)}, {"act", q("terminal.attach")}, {"pv", "1"},
		{"sid", q(sid)}, {"cid", q(cid)}, {"trn", q("relay")},
		{"cnf", obj{{"x5t#S256", q(b64(fpB[:]))}}.String()},
	}
}

func opClaims(act, res string) obj {
	return obj{
		{"iss", q(cpOrigin)}, {"aud", q("lem:machine:" + machineID)}, {"sub", q(userID)}, {"ten", q(tenantID)},
		{"jti", q(randomID("op jti " + act))}, {"iat", n(iat)}, {"nbf", n(iat)}, {"exp", n(iat + 60)}, {"pev", n(epochMax)},
		{"mkv", "1"}, {"res", q(res)}, {"act", q(act)}, {"pv", "1"},
		{"opk", q("opkey-" + act)}, {"rqh", q(b64(sha("request " + act)))},
	}
}

func header(typ, kid string) obj {
	return obj{{"alg", q("EdDSA")}, {"typ", q(typ)}, {"kid", q(kid)}}
}

func signRaw(key ed25519.PrivateKey, hdr, payload string) string {
	in := b64([]byte(hdr)) + "." + b64([]byte(payload))
	return in + "." + b64(ed25519.Sign(key, []byte(in)))
}

func baseConnToken() string {
	return signRaw(anchorKey.priv, header("lem-conn+jwt", anchorKid).String(), connClaims().String())
}

type permitFile struct {
	Comment    string         `json:"$comment"`
	Version    int            `json:"version"`
	Context    permitContext  `json:"context"`
	Keys       map[string]any `json:"keys"`
	Connection []casePermit   `json:"connection"`
	Operation  []casePermit   `json:"operation"`
	Replay     []caseReplay   `json:"replay"`
	OpRequest  []casePermit   `json:"operation_request"`
}

type permitContext struct {
	CPOrigin       string              `json:"cp_origin"`
	MachineID      string              `json:"machine_id"`
	KeyVersion     int                 `json:"key_version"`
	Owner          map[string]string   `json:"owner"`
	PolicyEpochMax int                 `json:"policy_epoch_max"`
	Revoked        []string            `json:"revoked"`
	Resources      []map[string]string `json:"resources"`
	CPNow          int64               `json:"cp_now"`
	Anchors        []map[string]string `json:"anchors"`
	Note           string              `json:"note"`
}

type casePermit struct {
	ID         string         `json:"id"`
	Token      string         `json:"token"`
	HeaderJSON string         `json:"header_json,omitempty"`
	Payload    string         `json:"payload_json,omitempty"`
	CID        string         `json:"binding_cid,omitempty"`
	Transport  string         `json:"binding_transport,omitempty"`
	OpKey      string         `json:"op_key,omitempty"`
	ReqHash    string         `json:"request_hash_hex,omitempty"`
	OK         bool           `json:"ok"`
	Reason     string         `json:"reason,omitempty"`
	Grant      map[string]any `json:"grant,omitempty"`
	PermitHash string         `json:"permit_hash_hex"`
	SignedByGo bool           `json:"signed_by_go,omitempty"`
	AdvanceS   int64          `json:"advance_s,omitempty"`
	RequestHex string         `json:"request_hex,omitempty"`
	Note       string         `json:"note,omitempty"`
}

type caseReplay struct {
	ID    string       `json:"id"`
	Kind  string       `json:"kind"`
	Steps []casePermit `json:"steps"`
}

func permitVectors() (*permitFile, error) {
	pf := &permitFile{
		Comment: "Permit vectors (one resource per permit), generated by " +
			"internal/protocol/vectorgen. Each case is verified by a fresh host verifier built from context; " +
			"replay cases run their steps on one verifier. reason is the audit code the verifier records. The browser role " +
			"computes permit_hash_hex for every token. Regenerate deliberately, never to make a red test green.",
		Version: 1,
		Context: permitContext{
			CPOrigin: cpOrigin, MachineID: machineID, KeyVersion: 1,
			Owner:          map[string]string{"iss": cpOrigin, "sub": userID, "ten": tenantID},
			PolicyEpochMax: epochMax,
			Revoked:        []string{revokedJTI},
			Resources: []map[string]string{
				{"kind": "terminal", "id": termID},
				{"kind": "app", "id": appID},
			},
			CPNow:   cpNow,
			Anchors: []map[string]string{{"kid": anchorKid, "pub_hex": anchorKey.Pub}},
			Note: "CP time is cp_now at the moment of verification (session anchored at monotonic 0, clock at 0); " +
				"a replay step's advance_s moves the monotonic clock forward before that step. A connection grant is " +
				"read after the full handshake (answer with cnf, then the certificate whose SHA-256 is cnf); its " +
				"not_after is cp_now + 300 (the lease). An operation grant's is exp + 30. operation_request cases go " +
				"through ForOperationRequest with request_hex as the received bytes.",
		},
		Keys: map[string]any{
			"anchor":          map[string]string{"kid": anchorKid, "seed_hex": anchorKey.Seed, "pub_hex": anchorKey.Pub},
			"previous_anchor": map[string]string{"kid": prevKid, "seed_hex": prevAnchorKey.Seed, "pub_hex": prevAnchorKey.Pub, "note": "not in context.anchors"},
			"other":           map[string]string{"seed_hex": otherKey.Seed, "pub_hex": otherKey.Pub},
		},
	}
	pf.Connection = connectionCases()
	pf.Operation = operationCases()
	pf.Replay = replayCases()
	pf.OpRequest = operationRequestCases()
	return pf, nil
}

func permitCase(id, token string, hdr, payload string) casePermit {
	c := casePermit{ID: id, Token: token, PermitHash: hx(sha(token))}
	if isPrintable(hdr) {
		c.HeaderJSON = hdr
	}
	if isPrintable(payload) && len(payload) < 4096 {
		c.Payload = payload
	}
	return c
}

func isPrintable(s string) bool {
	for _, r := range s {
		if r == 0xfffd || r < 0x20 {
			return false
		}
	}
	return s != ""
}

func connGrant(res, kind, act, transport string) map[string]any {
	return map[string]any{
		"permit_id":    jti,
		"principal":    map[string]string{"iss": cpOrigin, "sub": userID, "ten": tenantID},
		"machine":      machineID,
		"resource":     map[string]string{"kind": kind, "id": res},
		"actions":      []string{act},
		"policy_epoch": epochMax,
		"not_after":    cpNow + 300,
		"transport":    transport,
	}
}

func connectionCases() []casePermit {
	hdr := header("lem-conn+jwt", anchorKid)
	claims := connClaims()
	key := anchorKey.priv

	signed := func(id string, h, p obj) casePermit {
		hs, ps := h.String(), p.String()
		c := permitCase(id, signRaw(key, hs, ps), hs, ps)
		c.CID = cid
		return c
	}
	okCase := func(c casePermit, g map[string]any) casePermit { c.OK, c.Grant = true, g; return c }
	rej := func(c casePermit, reason, note string) casePermit { c.Reason, c.Note = reason, note; return c }
	claimsRej := func(id string, p obj, note string) casePermit { return rej(signed(id, hdr, p), "claims", note) }
	raw := func(id, token, reason, note string) casePermit {
		c := permitCase(id, token, "", "")
		c.CID, c.Reason, c.Note = cid, reason, note
		return c
	}

	base := okCase(signed("conn-ok", hdr, claims), connGrant(termID, "terminal", "terminal.attach", "relay"))
	base.SignedByGo = true
	baseTok := base.Token
	parts := strings.Split(baseTok, ".")
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])

	var cs []casePermit
	cs = append(cs, base)

	// --- accepted variants
	auto := okCase(signed("conn-ok-auto", hdr, claims.set("trn", q("auto"))), connGrant(termID, "terminal", "terminal.attach", "auto"))
	cs = append(cs, auto)
	autoRelay := okCase(signed("conn-ok-auto-request-relay", hdr, claims.set("trn", q("auto"))),
		connGrant(termID, "terminal", "terminal.attach", "relay"))
	autoRelay.Transport, autoRelay.Note = "relay", "the stricter transport wins"
	cs = append(cs, autoRelay)
	relayAuto := okCase(signed("conn-ok-relay-request-auto", hdr, claims), connGrant(termID, "terminal", "terminal.attach", "relay"))
	relayAuto.Transport, relayAuto.Note = "auto", "signed relay beats the unsigned request"
	cs = append(cs, relayAuto)
	cs = append(cs, okCase(signed("conn-ok-app", hdr, claims.set("res", q(appID)).set("act", q("app.open"))),
		connGrant(appID, "app", "app.open", "relay")))
	cs = append(cs, okCase(signed("conn-ok-header-reordered", obj{{"kid", q(anchorKid)}, {"typ", q("lem-conn+jwt")}, {"alg", q("EdDSA")}}, claims),
		connGrant(termID, "terminal", "terminal.attach", "relay")))
	cs = append(cs, okCase(signed("conn-ok-lifetime-120", hdr, claims.set("exp", n(iat+120))), connGrant(termID, "terminal", "terminal.attach", "relay")))
	cs = append(cs, okCase(signed("conn-ok-nbf-plus-30", hdr, claims.set("iat", n(cpNow+30)).set("nbf", n(cpNow+30)).set("exp", n(cpNow+90))),
		connGrant(termID, "terminal", "terminal.attach", "relay")))
	cs = append(cs, okCase(signed("conn-ok-exp-minus-29", hdr, claims.set("iat", n(cpNow-89)).set("nbf", n(cpNow-89)).set("exp", n(cpNow-29))),
		connGrant(termID, "terminal", "terminal.attach", "relay")))
	g := connGrant(termID, "terminal", "terminal.attach", "relay")
	g["policy_epoch"] = epochMax + 1
	cs = append(cs, okCase(signed("conn-ok-higher-epoch", hdr, claims.set("pev", n(epochMax+1))), g))
	cs = append(cs, okCase(signed("conn-ok-escaped-string", hdr, claims.set("sub", `"u_01JDX5Q0Z8K3M4N5P6R7S8T9AB"`)),
		connGrant(termID, "terminal", "terminal.attach", "relay")))

	// --- size and structure
	cs = append(cs,
		raw("conn-empty", "", "size", ""),
		rej(signed("conn-oversize", hdr, claims.add("pad", q(strings.Repeat("x", 13000)))), "size", "token > 16 KiB"),
		raw("conn-two-segments", parts[0]+"."+parts[1], "malformed", ""),
		raw("conn-four-segments", baseTok+".x", "malformed", ""),
		raw("conn-trailing-dot", baseTok+".", "malformed", ""),
		raw("conn-empty-signature", parts[0]+"."+parts[1]+".", "malformed", ""),
		raw("conn-padded-signature", baseTok+"==", "malformed", ""),
		raw("conn-std-alphabet", parts[0]+"."+parts[1]+"."+base64.RawStdEncoding.EncodeToString(sig), "malformed", "standard alphabet"),
		raw("conn-newline-in-segment", parts[0]+"."+parts[1][:10]+"\n"+parts[1][10:]+"."+parts[2], "malformed", ""),
	)
	if !strings.ContainsAny(base64.RawStdEncoding.EncodeToString(sig), "+/") {
		panic("std-alphabet case needs a + or / in the signature")
	}

	// --- header
	hs := func(id string, h obj, note string) casePermit { return rej(signed(id, h, claims), "header", note) }
	cs = append(cs,
		raw("conn-alg-none", b64([]byte(`{"alg":"none","typ":"lem-conn+jwt","kid":"`+anchorKid+`"}`))+"."+parts[1]+".", "malformed",
			"alg none with an empty signature"),
		hs("conn-alg-none-with-signature", hdr.set("alg", q("none")), "alg none, signed anyway"),
		hs("conn-alg-hs256", hdr.set("alg", q("HS256")), "HS256 header with an EdDSA signature"),
		hs("conn-alg-lower", hdr.set("alg", q("eddsa")), ""),
		hs("conn-alg-ed25519", hdr.set("alg", q("Ed25519")), "RFC 9864 name, not accepted"),
		hs("conn-alg-es256", hdr.set("alg", q("ES256")), ""),
		hs("conn-alg-missing", hdr.del("alg"), ""),
		hs("conn-alg-number", hdr.set("alg", "1"), ""),
		hs("conn-typ-op", hdr.set("typ", q("lem-op+jwt")), "operation typ on connection.request"),
		hs("conn-typ-jwt", hdr.set("typ", q("JWT")), ""),
		hs("conn-typ-missing", hdr.del("typ"), ""),
		hs("conn-kid-missing", hdr.del("kid"), ""),
		hs("conn-kid-unknown", hdr.set("kid", q("cp-2099-01")), ""),
		hs("conn-kid-number", hdr.set("kid", "1"), ""),
		hs("conn-jku", hdr.add("jku", q("https://evil.example/jwks")), ""),
		hs("conn-jwk", hdr.add("jwk", obj{{"kty", q("OKP")}, {"crv", q("Ed25519")}, {"x", q(b64(otherKey.pub()))}}.String()), ""),
		hs("conn-x5u", hdr.add("x5u", q("https://evil.example/c")), ""),
		hs("conn-x5c", hdr.add("x5c", `["MIIB"]`), ""),
		hs("conn-crit", hdr.add("crit", `["exp"]`), ""),
		hs("conn-b64-false", hdr.add("b64", "false"), "RFC 7797"),
		hs("conn-cty", hdr.add("cty", q("JWT")), "any other parameter rejects"),
		hs("conn-dup-alg", hdr.add("alg", q("EdDSA")), "duplicate alg, same value"),
		hs("conn-dup-kid", obj{{"alg", q("EdDSA")}, {"typ", q("lem-conn+jwt")}, {"kid", q("cp-2099-01")}, {"kid", q(anchorKid)}}, "last-wins parsers see a known kid"),
		hs("conn-dup-case-folded", hdr.add("Alg", q("none")), "\"Alg\" beside \"alg\": ASCII case folding collides"),
		hs("conn-dup-escaped", hdr.addRawKey(`"\u0061lg"`, q("EdDSA")), "alg twice, once as \\u0061lg"),
		rej(signed("conn-header-empty-object", obj{}, claims), "header", "header is {}"),
	)
	// header that is not an object at all
	{
		h := `["EdDSA"]`
		c := permitCase("conn-header-not-object", signRaw(key, h, claims.String()), h, claims.String())
		c.CID, c.Reason = cid, "header"
		cs = append(cs, c)
		hb := `{"alg":"EdDSA","typ":"lem-conn+jwt","kid":"` + anchorKid + "\xff" + `"}`
		c = permitCase("conn-header-invalid-utf8", signRaw(key, hb, claims.String()), hb, claims.String())
		c.CID, c.Reason = cid, "header"
		cs = append(cs, c)
		hh := `{"alg":"HS256","typ":"lem-conn+jwt","kid":"` + anchorKid + `"}`
		in := b64([]byte(hh)) + "." + parts[1]
		mac := hmac.New(sha256.New, anchorKey.pub())
		mac.Write([]byte(in))
		c = permitCase("conn-hs256-keyed-with-public-key", in+"."+b64(mac.Sum(nil)), hh, "")
		c.CID, c.Reason, c.Note = cid, "header", "algorithm confusion: HMAC keyed with the anchor's public key"
		cs = append(cs, c)
		prev := signRaw(prevAnchorKey.priv, header("lem-conn+jwt", prevKid).String(), claims.String())
		c = permitCase("conn-kid-previous-session", prev, header("lem-conn+jwt", prevKid).String(), claims.String())
		c.CID, c.Reason, c.Note = cid, "header", "validly signed by an anchor of an earlier session"
		cs = append(cs, c)
	}

	// --- signature
	{
		flip := bytes.Clone(sig)
		flip[5] ^= 1
		cs = append(cs, raw("conn-sig-bit-flipped", parts[0]+"."+parts[1]+"."+b64(flip), "signature", ""))
		cs = append(cs, raw("conn-sig-short", parts[0]+"."+parts[1]+"."+b64(sig[:63]), "signature", "63 bytes"))
		cs = append(cs, raw("conn-sig-non-canonical-s", parts[0]+"."+parts[1]+"."+b64(cat(sig[:32], addLE(sig[32:], groupOrder))), "signature", "S + L"))
		other := signRaw(otherKey.priv, hdr.String(), claims.String())
		c := permitCase("conn-sig-other-key", other, hdr.String(), claims.String())
		c.CID, c.Reason, c.Note = cid, "signature", "right kid, wrong key"
		cs = append(cs, c)
		ps := claims.set("sub", q(otherUser)).String()
		cs = append(cs, raw("conn-payload-swapped", parts[0]+"."+b64([]byte(ps))+"."+parts[2], "signature", "payload replaced after signing"))
		hsig := b64([]byte(obj{{"typ", q("lem-conn+jwt")}, {"alg", q("EdDSA")}, {"kid", q(anchorKid)}}.String()))
		cs = append(cs, raw("conn-header-reencoded", hsig+"."+parts[1]+"."+parts[2], "signature", "same header members, different bytes"))
	}

	// --- claims: presence, type, duplicates, unknown members
	for _, m := range claims {
		cs = append(cs, claimsRej("conn-missing-"+m.k, claims.del(m.k), "required claim absent"))
	}
	cs = append(cs,
		claimsRej("conn-exp-string", claims.set("exp", q(n(iat+60))), "non-numeric exp"),
		claimsRej("conn-exp-float", claims.set("exp", n(iat+60)+".0"), "fraction"),
		claimsRej("conn-exp-exponent", claims.set("exp", "1.79580006e9"), "exponent"),
		claimsRej("conn-exp-negative", claims.set("exp", "-1"), ""),
		claimsRej("conn-exp-null", claims.set("exp", "null"), ""),
		claimsRej("conn-exp-leading-zero", claims.set("exp", "0"+n(iat+60)), ""),
		claimsRej("conn-exp-2^53", claims.set("exp", "9007199254740992"), "beyond 2^53 - 1"),
		claimsRej("conn-iat-bool", claims.set("iat", "true"), ""),
		claimsRej("conn-pev-string", claims.set("pev", q("4")), ""),
		claimsRej("conn-mkv-zero", claims.set("mkv", "0"), ""),
		claimsRej("conn-mkv-2^32", claims.set("mkv", "4294967296"), ""),
		claimsRej("conn-pv-2", claims.set("pv", "2"), ""),
		claimsRej("conn-pv-string", claims.set("pv", q("1")), ""),
		claimsRej("conn-dup-aud", claims.add("aud", q("lem:machine:"+machineID)), "duplicate claim, same value"),
		claimsRej("conn-dup-exp-later", claims.add("exp", n(iat+6000)), "last-wins parsers see a later exp"),
		claimsRej("conn-dup-cnf-member", claims.set("cnf", `{"x5t#S256":`+q(b64(fpOther[:]))+`,"x5t#S256":`+q(b64(fpB[:]))+`}`), "duplicate inside cnf"),
		claimsRej("conn-unknown-claim", claims.add("adm", "true"), "unknown claims are refused"),
		claimsRej("conn-dup-case-folded-claim", claims.add("AUD", q("lem:machine:"+otherMach)), "\"AUD\" beside \"aud\""),
		claimsRej("conn-scp-list", claims.add("scp", `[{"kind":"terminal","id":"`+termID+`","act":["terminal.attach"]}]`), "the list form is not accepted"),
		claimsRej("conn-res-list-one", claims.set("res", `["`+termID+`"]`), "res as a list of one"),
		claimsRej("conn-res-list-two", claims.set("res", `["`+termID+`","`+appID+`"]`), "two resources"),
		claimsRej("conn-res-object", claims.set("res", `{"kind":"terminal","id":"`+termID+`"}`), "res as an object"),
		claimsRej("conn-act-list", claims.set("act", `["terminal.attach"]`), "act as a list"),
		claimsRej("conn-aud-array", claims.set("aud", `["lem:machine:`+machineID+`"]`), "aud must be a string"),
		claimsRej("conn-aud-no-prefix", claims.set("aud", q(machineID)), ""),
		claimsRej("conn-iss-slash", claims.set("iss", q(cpOrigin+"/")), "not a serialized origin"),
		claimsRej("conn-sub-space", claims.set("sub", q("u 1")), ""),
		claimsRej("conn-sub-empty", claims.set("sub", q("")), ""),
		claimsRej("conn-jti-short", claims.set("jti", q(jti[:21])), ""),
		claimsRej("conn-jti-stray-bits", claims.set("jti", q(jti[:21]+"B")), "22 chars but not 16 bytes exactly"),
		claimsRej("conn-cid-long", claims.set("cid", q(cid+"A")), ""),
		claimsRej("conn-sid-short", claims.set("sid", q(sid[:20])), ""),
		claimsRej("conn-trn-direct", claims.set("trn", q("direct")), ""),
		claimsRej("conn-trn-upper", claims.set("trn", q("RELAY")), ""),
		claimsRej("conn-cnf-short", claims.set("cnf", `{"x5t#S256":`+q(b64(fpB[:31]))+`}`), "31 bytes"),
		claimsRej("conn-cnf-padded", claims.set("cnf", `{"x5t#S256":`+q(b64(fpB[:])+"=")+`}`), "padding"),
		claimsRej("conn-cnf-extra", claims.set("cnf", `{"x5t#S256":`+q(b64(fpB[:]))+`,"jkt":"x"}`), "unknown cnf member"),
		claimsRej("conn-cnf-empty", claims.set("cnf", `{}`), ""),
		claimsRej("conn-cnf-string", claims.set("cnf", q(b64(fpB[:]))), ""),
		claimsRej("conn-res-number", claims.set("res", "1"), ""),
	)
	for _, bad := range []struct{ id, payload, note string }{
		{"conn-payload-array", `[` + claims.String() + `]`, "not an object"},
		{"conn-payload-trailing", claims.String() + `{}`, "two top-level values"},
		{"conn-payload-trailing-garbage", claims.String() + `x`, ""},
		{"conn-payload-invalid-utf8", strings.Replace(claims.String(), userID, "u_\xff", 1), "invalid UTF-8"},
		{"conn-payload-deep", claims.set("cnf", `{"x5t#S256":{"a":{"b":{"c":1}}}}`).String(), "nesting"},
		{"conn-payload-null", `null`, ""},
	} {
		c := permitCase(bad.id, signRaw(key, hdr.String(), bad.payload), hdr.String(), bad.payload)
		c.CID, c.Reason, c.Note = cid, "claims", bad.note
		cs = append(cs, c)
	}

	// --- bindings
	bind := func(id string, p obj, note string) casePermit { return rej(signed(id, hdr, p), "binding", note) }
	cs = append(cs,
		bind("conn-iss-other", claims.set("iss", q("https://other.lem.example")), ""),
		bind("conn-aud-other-machine", claims.set("aud", q("lem:machine:"+otherMach)), ""),
		bind("conn-ten-other", claims.set("ten", q(otherTen)), "another tenant"),
		bind("conn-mkv-stale", claims.set("mkv", "2"), "key_version mismatch"),
	)
	cidMismatch := signed("conn-cid-mismatch", hdr, claims)
	cidMismatch.CID, cidMismatch.Reason, cidMismatch.Note = randomID("other cid"), "binding", "message cid differs"
	cs = append(cs, cidMismatch)
	badTrn := signed("conn-request-transport-unknown", hdr, claims)
	badTrn.Transport, badTrn.Reason = "direct", "binding"
	cs = append(cs, badTrn)

	// --- time
	tm := func(id string, p obj, note string) casePermit { return rej(signed(id, hdr, p), "time", note) }
	cs = append(cs,
		tm("conn-lifetime-121", claims.set("exp", n(iat+121)), "exp - iat > 120"),
		tm("conn-lifetime-overflow", claims.set("exp", n(iat+9223372037)),
			"(exp - iat) * 1e9 overflows int64 to a negative Duration; must still be refused"),
		tm("conn-nbf-60-ahead", claims.set("iat", n(cpNow+60)).set("nbf", n(cpNow+60)).set("exp", n(cpNow+120)), ""),
		tm("conn-nbf-31-ahead", claims.set("iat", n(cpNow+31)).set("nbf", n(cpNow+31)).set("exp", n(cpNow+91)), "just outside tolerance"),
		tm("conn-expired-30", claims.set("iat", n(cpNow-90)).set("nbf", n(cpNow-90)).set("exp", n(cpNow-30)), "t = exp + 30"),
		tm("conn-iat-after-nbf", claims.set("iat", n(iat+1)), ""),
		tm("conn-nbf-equals-exp", claims.set("nbf", n(iat+60)), ""),
	)

	// --- epoch, revoked
	cs = append(cs,
		rej(signed("conn-pev-below-max", hdr, claims.set("pev", n(epochMax-1))), "epoch", ""),
		rej(signed("conn-jti-revoked", hdr, claims.set("jti", q(revokedJTI))), "revoked", ""),
	)

	// --- single-resource grammar
	sc := func(id string, p obj, note string) casePermit { return rej(signed(id, hdr, p), "scope", note) }
	cs = append(cs,
		sc("conn-act-mismatch-app-open-terminal", claims.set("act", q("app.open")), "app.open on a trm_ ID"),
		sc("conn-act-mismatch-attach-app", claims.set("res", q(appID)), "terminal.attach on an app_ ID"),
		sc("conn-act-create", claims.set("act", q("terminal.create")), "an operation action"),
		sc("conn-act-unknown", claims.set("act", q("terminal.view")), ""),
		sc("conn-act-empty", claims.set("act", q("")), ""),
		sc("conn-res-wildcard", claims.set("res", q("trm_*")), ""),
		sc("conn-res-prefix", claims.set("res", q("trm_01JDX5Q0")), "a prefix of an ID"),
		sc("conn-res-bare-prefix", claims.set("res", q("trm_")), ""),
		sc("conn-res-lower", claims.set("res", q(strings.ToLower(termID))), "ULIDs are canonical upper case"),
		sc("conn-res-ulid-overflow", claims.set("res", q("trm_81JDX5Q0Z8K3M4N5P6R7S8T9VW")), "first character above 7"),
		sc("conn-res-ulid-letter-u", claims.set("res", q("trm_01JDX5Q0Z8K3M4N5P6R7S8T9VU")), "U is not Crockford"),
		sc("conn-res-machine", claims.set("res", q(machineID)), "no machine-wide attach"),
		sc("conn-res-long", claims.set("res", q(termID+"0")), ""),
	)
	cs = append(cs, rej(signed("conn-res-nonexistent", hdr, claims.set("res", q(missingTrm))), "resource", "well-formed, not on this machine"))
	cs = append(cs, rej(signed("conn-res-wrong-kind", hdr, claims.set("res", q("app_"+termID[4:])).set("act", q("app.open"))), "resource", "no app has this ULID (a terminal does)"))

	// --- principal
	cs = append(cs, rej(signed("conn-sub-not-owner", hdr, claims.set("sub", q(otherUser))), "principal", "same tenant, another user"))
	return cs
}

func opGrant(act, kind, res string, p obj) map[string]any {
	var exp int64
	for _, m := range p {
		if m.k == "exp" {
			fmt.Sscan(m.v, &exp)
		}
	}
	var j string
	for _, m := range p {
		if m.k == "jti" {
			_ = json.Unmarshal([]byte(m.v), &j)
		}
	}
	return map[string]any{
		"permit_id":    j,
		"principal":    map[string]string{"iss": cpOrigin, "sub": userID, "ten": tenantID},
		"machine":      machineID,
		"resource":     map[string]string{"kind": kind, "id": res},
		"actions":      []string{act},
		"policy_epoch": epochMax,
		"not_after":    exp + 30,
	}
}

func operationCases() []casePermit {
	hdr := header("lem-op+jwt", anchorKid)
	key := anchorKey.priv
	mk := func(id string, h, p obj) casePermit {
		hs, ps := h.String(), p.String()
		c := permitCase(id, signRaw(key, hs, ps), hs, ps)
		var opk, rqh string
		for _, m := range p {
			switch m.k {
			case "opk":
				_ = json.Unmarshal([]byte(m.v), &opk)
			case "rqh":
				_ = json.Unmarshal([]byte(m.v), &rqh)
			}
		}
		c.OpKey = opk
		if b, err := base64.RawURLEncoding.DecodeString(rqh); err == nil && len(b) == 32 {
			c.ReqHash = hx(b)
		} else {
			c.ReqHash = hx(sha("request terminal.create"))
		}
		return c
	}
	okC := func(id, act, kind, res string) casePermit {
		p := opClaims(act, res)
		c := mk(id, hdr, p)
		c.OK, c.Grant = true, opGrant(act, kind, res, p)
		return c
	}
	rej := func(c casePermit, reason, note string) casePermit { c.Reason, c.Note = reason, note; return c }
	create := opClaims("terminal.create", machineID)

	first := okC("op-ok-terminal-create", "terminal.create", "machine", machineID)
	first.SignedByGo = true
	cs := []casePermit{
		first,
		okC("op-ok-app-create", "app.create", "machine", machineID),
		okC("op-ok-terminal-stop", "terminal.stop", "terminal", termID),
		okC("op-ok-app-delete", "app.delete", "app", appID),
		okC("op-ok-terminal-rename", "terminal.rename", "terminal", termID),
		okC("op-ok-app-rename", "app.rename", "app", appID),
	}
	life60 := mk("op-ok-lifetime-60", hdr, create)
	life60.OK, life60.Grant = true, opGrant("terminal.create", "machine", machineID, create)
	cs = append(cs, life60)

	opkMismatch := mk("op-opk-mismatch", hdr, create)
	opkMismatch.OpKey = "opkey-other"
	rqhMismatch := mk("op-rqh-mismatch", hdr, create)
	rqhMismatch.ReqHash = hx(sha("request with other args"))
	cs = append(cs,
		rej(mk("op-typ-conn", header("lem-conn+jwt", anchorKid), create), "header", "connection typ on operation.request"),
		rej(mk("op-lifetime-61", hdr, create.set("exp", n(iat+61))), "time", "exp - iat > 60 for operations"),
		rej(mk("op-lifetime-overflow", hdr, create.set("exp", n(iat+9223372037))), "time", "Duration overflow"),
		rej(mk("op-with-cnf", hdr, create.add("cnf", `{"x5t#S256":`+q(b64(fpB[:]))+`}`)), "claims", "no cnf in operation permits"),
		rej(mk("op-with-sid", hdr, create.add("sid", q(sid))), "claims", ""),
		rej(mk("op-with-cid", hdr, create.add("cid", q(cid))), "claims", ""),
		rej(mk("op-with-trn", hdr, create.add("trn", q("relay"))), "claims", ""),
		rej(mk("op-scp-list", hdr, create.add("scp", `[{"kind":"machine","id":"`+machineID+`","act":["terminal.create"]}]`)), "claims", "the list form is not accepted"),
		rej(mk("op-res-list", hdr, create.set("res", `["`+machineID+`"]`)), "claims", ""),
		rej(mk("op-missing-opk", hdr, create.del("opk")), "claims", ""),
		rej(mk("op-missing-rqh", hdr, create.del("rqh")), "claims", ""),
		rej(mk("op-rqh-short", hdr, create.set("rqh", q(b64(sha("x")[:31])))), "claims", "31 bytes"),
		rej(mk("op-opk-space", hdr, create.set("opk", q("op key"))), "claims", ""),
		rej(mk("op-attach-on-machine", hdr, create.set("act", q("terminal.attach"))), "scope", "a stream action"),
		rej(mk("op-create-other-machine", hdr, create.set("res", q(otherMach))), "scope", ""),
		rej(mk("op-create-on-terminal", hdr, create.set("res", q(termID))), "scope", "create names the machine"),
		rej(mk("op-stop-on-machine", hdr, opClaims("terminal.stop", machineID)), "scope", ""),
		rej(mk("op-delete-on-terminal", hdr, opClaims("app.delete", termID)), "scope", ""),
		rej(mk("op-stop-nonexistent", hdr, opClaims("terminal.stop", missingTrm)), "resource", ""),
		rej(mk("op-rename-on-machine", hdr, opClaims("terminal.rename", machineID)), "scope", "a rename names the terminal"),
		rej(mk("op-app-rename-on-terminal", hdr, opClaims("app.rename", termID)), "scope", "app.rename names an app"),
		rej(mk("op-rename-nonexistent", hdr, opClaims("terminal.rename", missingTrm)), "resource", ""),
		rej(mk("op-sub-not-owner", hdr, create.set("sub", q(otherUser))), "principal", ""),
		rej(mk("op-aud-other-machine", hdr, create.set("aud", q("lem:machine:"+otherMach)).set("res", q(otherMach))), "binding", ""),
		rej(mk("op-pev-below-max", hdr, create.set("pev", n(epochMax-1))), "epoch", ""),
		rej(opkMismatch, "operation", "a different operation key"),
		rej(rqhMismatch, "operation", "same key, different args"),
	)
	return cs
}

func replayCases() []caseReplay {
	hdr := header("lem-conn+jwt", anchorKid)
	conn := func(p obj, bindCID string) casePermit {
		hs, ps := hdr.String(), p.String()
		c := permitCase("", signRaw(anchorKey.priv, hs, ps), hs, ps)
		c.CID = bindCID
		return c
	}
	ok := func(c casePermit, id string) casePermit {
		c.ID, c.OK = id, true
		c.Grant = connGrant(termID, "terminal", "terminal.attach", "relay")
		return c
	}
	replay := func(c casePermit, id string) casePermit { c.ID, c.Reason = id, "replay"; return c }
	timeRej := func(c casePermit, id string) casePermit {
		c.ID, c.OK, c.Grant, c.Reason = id, false, nil, "time"
		return c
	}
	at := func(c casePermit, advance int64) casePermit { c.AdvanceS = advance; return c }
	cid2 := randomID("cid 2")
	jti2 := randomID("jti 2")
	base := conn(connClaims(), cid)
	g2 := connGrant(termID, "terminal", "terminal.attach", "relay")
	g2["permit_id"] = jti2

	opHdr := header("lem-op+jwt", anchorKid)
	op := opClaims("terminal.create", machineID)
	opTok := signRaw(anchorKey.priv, opHdr.String(), op.String())
	opCase := func(id string, okv bool) casePermit {
		c := permitCase(id, opTok, opHdr.String(), op.String())
		c.OpKey, c.ReqHash, c.OK = "opkey-terminal.create", hx(sha("request terminal.create")), okv
		if okv {
			c.Grant = opGrant("terminal.create", "machine", machineID, op)
		} else {
			c.Reason = "replay"
		}
		return c
	}
	sameJTIOtherCID := conn(connClaims().set("cid", q(cid2)), cid2)
	otherJTISameCID := conn(connClaims().set("jti", q(jti2)), cid)
	otherBoth := conn(connClaims().set("jti", q(jti2)).set("cid", q(cid2)), cid2)
	okOther := ok(otherBoth, "second-permit")
	okOther.Grant = g2
	return []caseReplay{
		{ID: "replay-same-token", Kind: "connection", Steps: []casePermit{ok(base, "first"), replay(base, "again")}},
		{ID: "replay-until-exp-plus-30", Kind: "connection", Steps: []casePermit{
			ok(base, "first"),
			at(replay(base, "at-exp-plus-29"), 79),
			at(timeRej(base, "at-exp-plus-31"), 2),
		}},
		{ID: "replay-same-jti-other-cid", Kind: "connection", Steps: []casePermit{ok(base, "first"), replay(sameJTIOtherCID, "same-jti")}},
		{ID: "replay-same-cid-other-jti", Kind: "connection", Steps: []casePermit{ok(base, "first"), replay(otherJTISameCID, "same-cid")}},
		{ID: "replay-distinct-permits", Kind: "connection", Steps: []casePermit{ok(base, "first"), okOther}},
		{ID: "replay-operation", Kind: "operation", Steps: []casePermit{opCase("first", true), opCase("again", false)}},
		{ID: "replay-operation-until-exp-plus-30", Kind: "operation", Steps: []casePermit{
			opCase("first", true),
			at(opCase("at-exp-plus-29", false), 79),
			at(timeRej(opCase("at-exp-plus-31", false), "at-exp-plus-31"), 2),
		}},
	}
}

// operationRequestCases: ForOperationRequest, where the engine hashes the
// received request bytes, verifies the permit against that hash, and only
// then parses the document strictly.
func operationRequestCases() []casePermit {
	hdr := header("lem-op+jwt", anchorKid)
	doc := `{"key":"opkey-terminal.create","kind":"terminal.create","target":{"kind":"machine","id":"` + machineID + `"},"args":{"label":"build","cols":80,"rows":24}}`
	rqhOf := func(raw string) string {
		h := sha256.Sum256(cat(dTag("lem-op-request-v1"), []byte(raw)))
		return b64(h[:])
	}
	mk := func(id, signedFor, sent string, ok bool, reason, note string) casePermit {
		p := opClaims("terminal.create", machineID).set("jti", q(randomID("op request "+id))).set("rqh", q(rqhOf(signedFor)))
		c := permitCase(id, signRaw(anchorKey.priv, hdr.String(), p.String()), hdr.String(), p.String())
		c.RequestHex, c.OK, c.Reason, c.Note = hx([]byte(sent)), ok, reason, note
		if ok {
			c.Grant = opGrant("terminal.create", "machine", machineID, p)
		}
		return c
	}
	spaced := strings.Replace(doc, `"kind":"terminal.create",`, `"kind": "terminal.create",`, 1)
	dup := strings.Replace(doc, `"kind":"terminal.create",`, `"kind":"terminal.create","kind":"app.create",`, 1)
	otherKey := strings.Replace(doc, `"opkey-terminal.create"`, `"opkey-other"`, 1)
	badUTF8 := strings.Replace(doc, `"build"`, "\"b\xffd\"", 1)
	big := strings.Replace(doc, `"build"`, q(strings.Repeat("x", 16<<10)), 1)
	caseKey := strings.Replace(doc, `{"key":"opkey-terminal.create",`, `{"key":"opkey-terminal.create","Key":"opkey-other",`, 1)
	caseKind := strings.Replace(doc, `"kind":"terminal.create",`, `"kind":"terminal.create","KIND":"app.create",`, 1)
	unknown := strings.Replace(doc, `{"key":`, `{"note":"x","key":`, 1)
	wrongKind := strings.Replace(doc, `"kind":"terminal.create",`, `"kind":"app.create",`, 1)
	wrongTarget := strings.Replace(doc, machineID, otherMach, 1)
	targetTerm := strings.Replace(doc, `{"kind":"machine","id":"`+machineID+`"}`, `{"kind":"terminal","id":"`+termID+`"}`, 1)
	targetExtra := strings.Replace(doc, `"id":"`+machineID+`"}`, `"id":"`+machineID+`","x":1}`, 1)
	argsList := strings.Replace(doc, `"args":{"label":"build","cols":80,"rows":24}`, `"args":["build"]`, 1)
	noArgs := strings.Replace(doc, `,"args":{"label":"build","cols":80,"rows":24}`, ``, 1)
	argsFolded := strings.Replace(doc, `"label":"build",`, `"label":"build","Label":"other",`, 1)
	return []casePermit{
		mk("opreq-ok", doc, doc, true, "", ""),
		mk("opreq-whitespace-changed", doc, spaced, false, "operation", "the relayed bytes differ by one space"),
		mk("opreq-duplicate-member", dup, dup, false, "operation", "hash matches, strict parse refuses the duplicate"),
		mk("opreq-key-not-opk", otherKey, otherKey, false, "operation", "the document's key differs from opk"),
		mk("opreq-not-object", `["`+doc+`"]`, `["`+doc+`"]`, false, "operation", ""),
		mk("opreq-invalid-utf8", badUTF8, badUTF8, false, "operation", ""),
		mk("opreq-oversize", big, big, false, "size", "over 16 KiB"),
		mk("opreq-case-folded-key", caseKey, caseKey, false, "operation", "\"Key\" beside \"key\": struct decoding would see another key"),
		mk("opreq-case-folded-kind", caseKind, caseKind, false, "operation", ""),
		mk("opreq-unknown-member", unknown, unknown, false, "operation", "only key, kind, target and args"),
		mk("opreq-kind-not-act", wrongKind, wrongKind, false, "operation", "document kind app.create, permit act terminal.create"),
		mk("opreq-target-other-machine", wrongTarget, wrongTarget, false, "operation", "target is not the permit's res"),
		mk("opreq-target-not-machine", targetTerm, targetTerm, false, "operation", "a create targets the machine"),
		mk("opreq-target-extra-member", targetExtra, targetExtra, false, "operation", ""),
		mk("opreq-args-not-object", argsList, argsList, false, "operation", ""),
		mk("opreq-args-missing", noArgs, noArgs, false, "operation", ""),
		mk("opreq-args-case-folded", argsFolded, argsFolded, false, "operation",
			"inside args only ASCII case folding catches it: the exact-member check does not look into args"),
		mk("opreq-empty", "", "", false, "size", ""),
	}
}
