// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/asn1"
	"encoding/binary"
	"errors"
	"io"
	"math/big"
)

// A browser's signing key: ECDSA P-256 over SHA-256, the signature as r ‖ s (IEEE P1363), which
// is what WebCrypto makes. The key never leaves the browser, so a permit alone opens nothing.

const DomainConnectDevice = "lem-connect-device-v1"

const P256SignatureLen = 64

const P256PublicKeyLen = 65

// SHA-256 of the uncompressed public key: how a device is named everywhere.
type DeviceID [32]byte

var ErrDeviceKey = errors.New("protocol: not an uncompressed P-256 public key")

func parseP256(pub []byte) (*ecdsa.PublicKey, error) {
	if len(pub) != P256PublicKeyLen || pub[0] != 4 {
		return nil, ErrDeviceKey
	}
	k, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), pub)
	if err != nil {
		return nil, ErrDeviceKey
	}
	return k, nil
}

func DeviceIDOf(pub []byte) (DeviceID, error) {
	if _, err := parseP256(pub); err != nil {
		return DeviceID{}, err
	}
	return sha256.Sum256(pub), nil
}

// Half the P-256 group order: an s above it is refused.
var p256HalfN = new(big.Int).Rsh(elliptic.P256().Params().N, 1)

// A signature (r, s) and (r, n−s) both verify; only the low one is taken, so no signed message
// has a second valid signature anyone could make from the first without the key.
func VerifyP256(pub, msg, sig []byte) bool {
	k, err := parseP256(pub)
	if err != nil || len(sig) != P256SignatureLen {
		return false
	}
	s := new(big.Int).SetBytes(sig[32:])
	if s.Cmp(p256HalfN) > 0 {
		return false
	}
	h := sha256.Sum256(msg)
	return ecdsa.Verify(k, h[:], new(big.Int).SetBytes(sig[:32]), s)
}

// LowS gives the low-s form of a 64-byte P-256 signature: s, or n−s when s is above half the order.
func LowS(sig []byte) []byte {
	out := append([]byte(nil), sig...)
	if len(sig) != P256SignatureLen {
		return out
	}
	s := new(big.Int).SetBytes(sig[32:])
	if s.Cmp(p256HalfN) > 0 {
		s.Sub(elliptic.P256().Params().N, s)
		s.FillBytes(out[32:])
	}
	return out
}

// What a browser does with WebCrypto; here for the vectors and the tests. A nil random source
// makes the signature deterministic.
func SignP256(random io.Reader, priv *ecdsa.PrivateKey, msg []byte) ([]byte, error) {
	h := sha256.Sum256(msg)
	der, err := priv.Sign(random, h[:], crypto.SHA256)
	if err != nil {
		return nil, err
	}
	var rs struct{ R, S *big.Int }
	if rest, err := asn1.Unmarshal(der, &rs); err != nil || len(rest) != 0 {
		return nil, errors.New("protocol: unreadable ECDSA signature")
	}
	out := make([]byte, P256SignatureLen)
	rs.R.FillBytes(out[:32])
	rs.S.FillBytes(out[32:])
	return LowS(out), nil
}

func GenerateP256() (*ecdsa.PrivateKey, []byte, error) {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	pub, err := k.PublicKey.Bytes()
	if err != nil {
		return nil, nil, err
	}
	return k, pub, nil
}

// For a person to compare between two screens: 60 bits of the device's name, in the machine
// fingerprint's alphabet and grouping. It decides nothing: the ceremony's MAC is what
// authenticates the browser, and where a program compares, it compares the whole name.
func (d DeviceID) Fingerprint() string {
	s := humanB32.EncodeToString(d[:8])
	return s[0:4] + "-" + s[4:8] + "-" + s[8:12]
}

// What the browser signs for one connection. Every value is one the engine holds itself: the
// permit it verified, its own certificate, the certificate the answer names, and the roster head
// it pinned.
type DeviceProof struct {
	CPOrigin           string
	CID                string
	MachineID          string
	KeyVersion         uint32
	PermitHash         [32]byte
	Resource           string
	Action             Action
	HostFingerprint    Fingerprint
	BrowserFingerprint Fingerprint
	Device             DeviceID
	RosterSeq          uint32
	RosterHead         [32]byte
}

func (m DeviceProof) Encode() ([]byte, error) {
	if err := ValidateOrigin(m.CPOrigin); err != nil {
		return nil, err
	}
	if m.KeyVersion == 0 {
		return nil, fieldErr("key_version", "must be at least 1")
	}
	b := appendDomain(make([]byte, 0, 384), DomainConnectDevice)
	var err error
	if b, err = appendStr16(b, "cp_origin", m.CPOrigin); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "cid", m.CID); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "machine_id", m.MachineID); err != nil {
		return nil, err
	}
	b = appendU32(b, m.KeyVersion)
	b = append(b, m.PermitHash[:]...)
	if b, err = appendStr16(b, "res", m.Resource); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "act", string(m.Action)); err != nil {
		return nil, err
	}
	b = appendFP(b, m.HostFingerprint)
	b = appendFP(b, m.BrowserFingerprint)
	b = append(b, m.Device[:]...)
	b = appendU32(b, m.RosterSeq)
	return append(b, m.RosterHead[:]...), nil
}

// What connection.answer carries beside the SDP.
type DeviceEvidence struct {
	Device     DeviceID
	Signature  []byte
	RosterSeq  uint32
	RosterHead [32]byte
	// The entries after the head the machine said it holds, when the browser's roster is longer.
	Roster []RosterEntry
	// Set when the signature is a tab's, made for the browser Device names: then Signature is
	// by the tab's key, and this is the browser's word for that key.
	Delegation *Delegation
}

// Strict: a member that does not decode is a refusal, never a missing proof.
func ParseDeviceEvidence(dk, dp string, seq uint64, head string) (DeviceEvidence, error) {
	d, err := decodeBase64URLN(dk, 32)
	if err != nil {
		return DeviceEvidence{}, fieldErr("dk", "not 32 bytes in base64url")
	}
	sig, err := decodeBase64URLN(dp, P256SignatureLen)
	if err != nil {
		return DeviceEvidence{}, fieldErr("dp", "not 64 bytes in base64url")
	}
	h, err := decodeBase64URLN(head, 32)
	if err != nil {
		return DeviceEvidence{}, fieldErr("rh", "not 32 bytes in base64url")
	}
	if seq > 0xffffffff {
		return DeviceEvidence{}, fieldErr("rs", "out of range")
	}
	return DeviceEvidence{Device: DeviceID(d), Signature: sig, RosterSeq: uint32(seq), RosterHead: [32]byte(h)}, nil
}

// A browser on the roster lets one page elsewhere prove in its place: a resource's own tab, which
// runs at another origin and cannot reach the browser's key. The browser signs the tab's key and
// the one resource on the one machine it is for; the tab then signs each connection with its own
// key and shows this beside it. It reaches nothing but that resource, and holds for as long as
// the browser that signed it is on the machine's roster.
const DomainDeviceDelegate = "lem-device-delegate-v1"

// The longest delegation as it travels, before base64url.
const MaxDelegationBytes = P256SignatureLen + 8 + P256PublicKeyLen + 32 + 2 + 255

type Delegation struct {
	// By the delegating browser's key, over DelegationMessage.
	Signature [P256SignatureLen]byte
	// Unix milliseconds after which it no longer holds; zero, no end of its own.
	NotAfterMs uint64
	// The tab's signing key, and the secret its origin made with it: the browser signed their
	// binding, which is all it was shown.
	TabKey    [P256PublicKeyLen]byte
	O         [32]byte
	TabOrigin string
}

// What the tab showed the browser of itself: SHA-256 over its secret and the RFC 7638 thumbprint
// of its key.
func TabBinding(o [32]byte, tabKey []byte) ([32]byte, error) {
	if _, err := parseP256(tabKey); err != nil {
		return [32]byte{}, err
	}
	canon := `{"crv":"P-256","kty":"EC","x":"` + EncodeBase64URL(tabKey[1:33]) + `","y":"` + EncodeBase64URL(tabKey[33:65]) + `"}`
	jkt := sha256.Sum256([]byte(canon))
	return sha256.Sum256(append(append(make([]byte, 0, 64), o[:]...), jkt[:]...)), nil
}

type DelegationMessage struct {
	CPOrigin   string
	TabOrigin  string
	Binding    [32]byte
	MachineID  string
	Resource   string
	NotAfterMs uint64
	Device     DeviceID
	RosterSeq  uint32
	RosterHead [32]byte
}

func (m DelegationMessage) Encode() ([]byte, error) {
	if err := ValidateOrigin(m.CPOrigin); err != nil {
		return nil, err
	}
	if err := ValidateOrigin(m.TabOrigin); err != nil {
		return nil, err
	}
	b := appendDomain(make([]byte, 0, 384), DomainDeviceDelegate)
	var err error
	if b, err = appendStr16(b, "cp_origin", m.CPOrigin); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "t_origin", m.TabOrigin); err != nil {
		return nil, err
	}
	b = append(b, m.Binding[:]...)
	if b, err = appendStr16(b, "machine_id", m.MachineID); err != nil {
		return nil, err
	}
	if b, err = appendStr16(b, "res", m.Resource); err != nil {
		return nil, err
	}
	b = binary.BigEndian.AppendUint64(b, m.NotAfterMs)
	b = append(b, m.Device[:]...)
	b = appendU32(b, m.RosterSeq)
	return append(b, m.RosterHead[:]...), nil
}

// As connection.answer carries it: sig ‖ u64 not_after_ms ‖ tab key ‖ o ‖ str16 t_origin.
func (d Delegation) Encode() ([]byte, error) {
	b := append(make([]byte, 0, MaxDelegationBytes), d.Signature[:]...)
	b = binary.BigEndian.AppendUint64(b, d.NotAfterMs)
	b = append(b, d.TabKey[:]...)
	b = append(b, d.O[:]...)
	return appendStr16(b, "t_origin", d.TabOrigin)
}

// Strict: every byte accounted for, the key a point on the curve, the origin an origin.
func ParseDelegation(dg string) (*Delegation, error) {
	bad := fieldErr("dg", "not a delegation")
	if len(dg) > (MaxDelegationBytes*4+2)/3 {
		return nil, bad
	}
	b, err := DecodeBase64URL(dg)
	const fixed = P256SignatureLen + 8 + P256PublicKeyLen + 32 + 2
	if err != nil || len(b) < fixed {
		return nil, bad
	}
	var d Delegation
	copy(d.Signature[:], b)
	b = b[P256SignatureLen:]
	d.NotAfterMs = binary.BigEndian.Uint64(b)
	b = b[8:]
	copy(d.TabKey[:], b)
	b = b[P256PublicKeyLen:]
	copy(d.O[:], b)
	b = b[32:]
	if n := int(binary.BigEndian.Uint16(b)); n != len(b)-2 {
		return nil, bad
	}
	d.TabOrigin = string(b[2:])
	if _, err := parseP256(d.TabKey[:]); err != nil || ValidateOrigin(d.TabOrigin) != nil {
		return nil, bad
	}
	return &d, nil
}
