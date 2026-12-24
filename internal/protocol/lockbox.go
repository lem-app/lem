// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"io"
)

// What a browser and a machine tell each other about Lock is relayed by a control plane that has no
// need to read it: which password managers hold somebody's passkeys, and when they changed. Both
// ways are sealed as the machine's secret is, the browser's to a key the machine tells it in a
// signed report, the machine's to a key made for the one request. It is privacy from a relay that
// only listens, and admits nobody: every pass, proof and Change counts by its own signature.

const (
	DomainLockRequest = "lem-lock-request-v1"
	DomainLockReport  = "lem-lock-report-v1"
	lockKeyInfo       = "lem-lock-key-v1"
	lockShownInfo     = "lem-lock-shown-v1"
	lockTakeInfo      = "lem-lock-take-v1"
	lockAnswerInfo    = "lem-lock-answer-v1"
	lockNamesInfo     = "lem-lock-names-wrap-v1"

	lockRequestHead = SecretKeyLen + 4
	// As relayed; longer runs of Changes go in several.
	MaxLockRequest = 90000

	LockNamesWrapLen = opNonceLen + 32 + 16
)

// LockKey is what a browser seals to: made from the operation secret, so there is no second key to
// store or to lose, and a new secret makes a new one.
func (s MachineSecret) LockKey(b OpBinding) (*ecdh.PrivateKey, error) {
	in, err := b.encode(appendDomain(nil, lockKeyInfo))
	if err != nil {
		return nil, err
	}
	// Out of range about once in 2^32.
	for n := byte(0); ; n++ {
		k, err := hkdf.Key(sha256.New, s[:], nil, string(append(in[:len(in):len(in)], n)), 32)
		if err != nil {
			return nil, err
		}
		if key, err := ecdh.P256().NewPrivateKey(k); err == nil {
			return key, nil
		}
	}
}

// WrapLockNames seals the key a lock's names are under for whoever holds this machine's operation
// secret, which with Lock on is a browser that showed a pass. The report it goes in is no secret from
// the control plane. r supplies the nonce: nil, except in the vectors.
func (s MachineSecret) WrapLockNames(r io.Reader, b OpBinding, lockID, key [32]byte) ([]byte, error) {
	g, err := s.lockNames(b)
	if err != nil {
		return nil, err
	}
	return sealNonce(r, g, key[:], lockID[:])
}

// The browser's side, for tests and the probe.
func (s MachineSecret) UnwrapLockNames(b OpBinding, lockID [32]byte, wrapped []byte) (key [32]byte, err error) {
	g, err := s.lockNames(b)
	if err != nil {
		return key, err
	}
	if len(wrapped) != LockNamesWrapLen {
		return key, reject(ReasonSize, "a wrapped names key of another length")
	}
	p, err := g.Open(nil, wrapped[:opNonceLen], wrapped[opNonceLen:], lockID[:])
	if err != nil {
		return key, err
	}
	return [32]byte(p), nil
}

func (s MachineSecret) lockNames(b OpBinding) (cipher.AEAD, error) {
	in, err := b.encode(appendDomain(nil, lockNamesInfo))
	if err != nil {
		return nil, err
	}
	k, err := hkdf.Key(sha256.New, s[:], nil, string(in), 32)
	if err != nil {
		return nil, err
	}
	return gcm(k)
}

// The browser's side of the next two is for tests and the probe.

func SealLockShown(b SecretBinding, lockKey, shown []byte) ([]byte, error) {
	return sealBox(rand.Reader, lockShownInfo, b, lockKey, nil, shown)
}

func OpenLockShown(b SecretBinding, key *ecdh.PrivateKey, sealed []byte) ([]byte, error) {
	return openBox(lockShownInfo, key, b, nil, sealed)
}

// LockRequest is what a lock.request carries.
type LockRequest struct {
	// The one-time key the answer is sealed to.
	EPK []byte
	// The last sequence number the browser holds.
	From uint32
	// A lock_take sealed to the machine's lock key, or nothing.
	Take []byte
}

func (r LockRequest) Encode() []byte {
	return append(appendU32(append([]byte(nil), r.EPK...), r.From), r.Take...)
}

func ParseLockRequest(raw []byte) (LockRequest, error) {
	if len(raw) < lockRequestHead || len(raw) > MaxLockRequest {
		return LockRequest{}, reject(ReasonSize, "lock request length out of range")
	}
	if _, err := ecdh.P256().NewPublicKey(raw[:SecretKeyLen]); err != nil {
		return LockRequest{}, reject(ReasonOperation, "the key asked with is not a point on P-256")
	}
	return LockRequest{EPK: raw[:SecretKeyLen], From: binary.BigEndian.Uint32(raw[SecretKeyLen:]), Take: raw[lockRequestHead:]}, nil
}

func SealLockTake(b SecretBinding, lockKey, take []byte) ([]byte, error) {
	return sealBox(rand.Reader, lockTakeInfo, b, lockKey, nil, take)
}

func OpenLockTake(b SecretBinding, key *ecdh.PrivateKey, sealed []byte) ([]byte, error) {
	return openBox(lockTakeInfo, key, b, nil, sealed)
}

func SealLockReport(b SecretBinding, epk, report []byte) ([]byte, error) {
	return sealBox(rand.Reader, lockAnswerInfo, b, epk, nil, report)
}

func OpenLockReport(b SecretBinding, key *ecdh.PrivateKey, sealed []byte) ([]byte, error) {
	return openBox(lockAnswerInfo, key, b, nil, sealed)
}

// What the permit binds.
func LockRequestHash(request []byte) [32]byte {
	return sha256.Sum256(append(appendDomain(nil, DomainLockRequest), request...))
}

// LockReportMessage is what the machine signs over its answer. The request holds a key made for it
// alone, so an old report answers no new question.
func LockReportMessage(b SecretBinding, request, sealed []byte) ([]byte, error) {
	m, err := b.encode(appendDomain(make([]byte, 0, 256), DomainLockReport))
	if err != nil {
		return nil, err
	}
	rh, sh := sha256.Sum256(request), sha256.Sum256(sealed)
	return append(append(m, rh[:]...), sh[:]...), nil
}

func VerifyLockReport(machineKey []byte, b SecretBinding, request, sealed, sig []byte) bool {
	if len(machineKey) != ed25519.PublicKeySize || len(sig) != ed25519.SignatureSize {
		return false
	}
	m, err := LockReportMessage(b, request, sealed)
	return err == nil && ed25519.Verify(machineKey, m, sig)
}
