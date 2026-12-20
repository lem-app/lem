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
	"errors"
	"io"
	"math/big"
)

// A browser's signing key: ECDSA P-256 over SHA-256, the signature as r ‖ s (IEEE P1363), which
// is what WebCrypto makes. The key never leaves the browser, so a permit alone opens nothing.

const DomainConnectDevice = "lem-connect-device-v1"

const P256SignatureLen = 64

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

func VerifyP256(pub, msg, sig []byte) bool {
	k, err := parseP256(pub)
	if err != nil || len(sig) != P256SignatureLen {
		return false
	}
	h := sha256.Sum256(msg)
	return ecdsa.Verify(k, h[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:]))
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
	return out, nil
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

// For a person to read off one screen and type at another: 60 bits of the device's name, in the
// machine fingerprint's alphabet and grouping. The ceremony's MAC is what authenticates the
// browser; lem approve also goes on only when the person typed this, which ties the browser
// they are looking at to the one that answered. Where no person compares, the whole name decides.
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
