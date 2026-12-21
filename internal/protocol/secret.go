// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"io"
)

// K_m reaches a browser from the machine alone. The browser makes a P-256 key pair for the one
// request, signs its public key with its roster key and a counter, and the machine, once that
// proof verifies under its roster, seals K_m to that key with one of its own made for the answer
// and signs the answer with its machine key. The relay sees two public keys and a ciphertext:
// it cannot open K_m, cannot send it to a key of its own choosing, and cannot answer for the
// machine. Browsers never hand K_m to each other.

const (
	DomainSecretRequest = "lem-secret-request-v1"
	DomainSecretReply   = "lem-secret-reply-v1"
	DomainSecretBehind  = "lem-secret-behind-v1"
	secretInfo          = "lem-secret-v1"

	// The uncompressed P-256 public key the browser asks with.
	SecretKeyLen = 65
	// The machine's one-time key ‖ nonce ‖ K_m ‖ tag.
	SecretSealedLen = SecretKeyLen + opNonceLen + MachineSecretLen + opTagLen
)

// What binds a request for K_m: the binding without an epoch, which the browser learns from the
// answer.
type SecretBinding struct {
	CPOrigin   string
	MachineID  string
	KeyVersion uint32
}

func (b SecretBinding) encode(dst []byte) ([]byte, error) {
	if err := ValidateOrigin(b.CPOrigin); err != nil {
		return nil, err
	}
	if b.KeyVersion == 0 {
		return nil, fieldErr("key_version", "must be at least 1")
	}
	var err error
	if dst, err = appendStr16(dst, "cp_origin", b.CPOrigin); err != nil {
		return nil, err
	}
	if dst, err = appendStr16(dst, "machine_id", b.MachineID); err != nil {
		return nil, err
	}
	return appendU32(dst, b.KeyVersion), nil
}

// What the permit binds: the browser's public key, nothing else of the request.
func SecretRequestHash(epk []byte) [32]byte {
	h := sha256.New()
	h.Write(appendDomain(nil, DomainSecretRequest))
	h.Write(epk)
	return [32]byte(h.Sum(nil))
}

// What a browser signs to ask for K_m: its one-time key, where the answer goes, under which
// roster head, and a counter the machine takes once.
type SecretProof struct {
	SecretBinding
	Key        [SecretKeyLen]byte
	Device     DeviceID
	RosterSeq  uint32
	RosterHead [32]byte
	Counter    uint64
}

func (m SecretProof) Encode() ([]byte, error) {
	b, err := m.SecretBinding.encode(appendDomain(make([]byte, 0, 256), DomainSecretRequest))
	if err != nil {
		return nil, err
	}
	b = append(b, m.Key[:]...)
	b = append(b, m.Device[:]...)
	b = appendU32(b, m.RosterSeq)
	b = append(b, m.RosterHead[:]...)
	return binary.BigEndian.AppendUint64(b, m.Counter), nil
}

func secretAEAD(shared []byte, b SecretBinding, epk, mepk []byte) (cipher.AEAD, error) {
	in, err := b.encode(appendDomain(nil, secretInfo))
	if err != nil {
		return nil, err
	}
	in = append(append(in, epk...), mepk...)
	key, err := hkdf.Key(sha256.New, shared, nil, string(in), 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// K_m and its epoch sealed to epk: the machine's one-time public key ‖ nonce ‖ AES-256-GCM(K_m)
// with the epoch as associated data. r supplies the one-time key and the nonce.
func (s MachineSecret) SealTo(r io.Reader, b SecretBinding, epoch uint32, epk []byte) ([]byte, error) {
	peer, err := ecdh.P256().NewPublicKey(epk)
	if err != nil {
		return nil, fieldErr("epk", "not a P-256 key")
	}
	if r == nil {
		r = rand.Reader
	}
	// A scalar from 32 random bytes, drawn again in the rare case it is out of range.
	var seed [32]byte
	var mine *ecdh.PrivateKey
	for {
		if _, err := io.ReadFull(r, seed[:]); err != nil {
			return nil, err
		}
		if mine, err = ecdh.P256().NewPrivateKey(seed[:]); err == nil {
			break
		}
	}
	shared, err := mine.ECDH(peer)
	if err != nil {
		return nil, err
	}
	mepk := mine.PublicKey().Bytes()
	a, err := secretAEAD(shared, b, epk, mepk)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, opNonceLen)
	if _, err := io.ReadFull(r, nonce); err != nil {
		return nil, err
	}
	out := append(append(make([]byte, 0, SecretSealedLen), mepk...), nonce...)
	return a.Seal(out, nonce, s[:], appendU32(nil, epoch)), nil
}

// The browser's side, for tests and the probe: K_m from what the machine sealed to epk.
func OpenSecret(priv *ecdh.PrivateKey, b SecretBinding, epoch uint32, sealed []byte) (MachineSecret, error) {
	if len(sealed) != SecretSealedLen {
		return MachineSecret{}, ErrOpSealed
	}
	mepk := sealed[:SecretKeyLen]
	peer, err := ecdh.P256().NewPublicKey(mepk)
	if err != nil {
		return MachineSecret{}, ErrOpSealed
	}
	shared, err := priv.ECDH(peer)
	if err != nil {
		return MachineSecret{}, ErrOpSealed
	}
	a, err := secretAEAD(shared, b, priv.PublicKey().Bytes(), mepk)
	if err != nil {
		return MachineSecret{}, err
	}
	nonce := sealed[SecretKeyLen : SecretKeyLen+opNonceLen]
	p, err := a.Open(nil, nonce, sealed[SecretKeyLen+opNonceLen:], appendU32(nil, epoch))
	if err != nil || len(p) != MachineSecretLen {
		return MachineSecret{}, ErrOpSealed
	}
	return MachineSecret(p), nil
}

// What the machine signs over its answer: the request it answers, the proof that sent it, the
// epoch and the sealed bytes.
type SecretReply struct {
	SecretBinding
	Epoch   uint32
	Key     [SecretKeyLen]byte
	Device  DeviceID
	Counter uint64
	Sealed  []byte
}

func (m SecretReply) Encode() ([]byte, error) {
	b, err := m.SecretBinding.encode(appendDomain(make([]byte, 0, 256), DomainSecretReply))
	if err != nil {
		return nil, err
	}
	b = appendU32(b, m.Epoch)
	b = append(b, m.Key[:]...)
	b = append(b, m.Device[:]...)
	b = binary.BigEndian.AppendUint64(b, m.Counter)
	sh := sha256.Sum256(m.Sealed)
	return append(b, sh[:]...), nil
}

func (m SecretReply) Verify(machineKey, sig []byte) bool {
	if len(machineKey) != ed25519.PublicKeySize || len(sig) != ed25519.SignatureSize {
		return false
	}
	msg, err := m.Encode()
	return err == nil && ed25519.Verify(machineKey, msg, sig)
}

// What the machine signs when a request for its secret came with a counter below its window: the
// request it answers, the proof that sent it, and the machine's count for that browser, past
// which the browser counts from then on. Nothing sealed: there is nothing to read.
type SecretBehind struct {
	SecretBinding
	Key     [SecretKeyLen]byte
	Device  DeviceID
	Counter uint64
	Max     uint64
}

func (m SecretBehind) Encode() ([]byte, error) {
	b, err := m.SecretBinding.encode(appendDomain(make([]byte, 0, 256), DomainSecretBehind))
	if err != nil {
		return nil, err
	}
	b = append(b, m.Key[:]...)
	b = append(b, m.Device[:]...)
	b = binary.BigEndian.AppendUint64(b, m.Counter)
	return binary.BigEndian.AppendUint64(b, m.Max), nil
}

func (m SecretBehind) Verify(machineKey, sig []byte) bool {
	if len(machineKey) != ed25519.PublicKeySize || len(sig) != ed25519.SignatureSize {
		return false
	}
	msg, err := m.Encode()
	return err == nil && ed25519.Verify(machineKey, msg, sig)
}
