// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
)

// An operation runs on a machine only on the word of a browser on the machine's roster, and the
// control plane that carries it learns that one happened and nothing of which. The browser seals
// the document under the machine's secret, which only the machine and the browsers linked to it
// hold, signs the sealed bytes with its own key and a counter, and the machine answers with a
// sealed reply it signs with its machine key. Requests are one size and replies are one size, so
// the bytes relayed do not tell one operation from another.

const (
	DomainOpDevice    = "lem-op-device-v1"
	DomainSealedReply = "lem-sealed-reply-v1"

	opArgsInfo  = "lem-op-args-v1"
	opReplyInfo = "lem-op-reply-v1"

	MachineSecretLen = 32
	opNonceLen       = 12
	opTagLen         = 16

	// Every operation document is padded to this, length prefix included: the longest valid
	// document (a terminal.create with a 4 KiB folder) fits with room.
	OpArgsPadded = 8 << 10
	// Every reply is padded to this, length prefix included: the longest is app.discover's list.
	OpReplyPadded = 32 << 10

	OpRequestLen = opNonceLen + OpArgsPadded + opTagLen
	OpReplyLen   = opNonceLen + OpReplyPadded + opTagLen

	// The counter a browser keeps per machine is remembered over the last this many values, so
	// operations sent close together may arrive in either order; any value seen, or older than
	// the window, is refused.
	OpCounterWindow = 64
)

// K_m: made by the engine, handed by the machine itself to each browser on its roster that asks,
// sealed to a key only that browser holds, never to a server.
type MachineSecret [MachineSecretLen]byte

var ErrOpSealed = errors.New("protocol: sealed operation does not open")

func NewMachineSecret() (MachineSecret, error) {
	var s MachineSecret
	_, err := rand.Read(s[:])
	return s, err
}

// Where a sealed operation is bound: one control plane, one machine, one machine key, and one
// K_m: the epoch counts the secrets the machine made, so one replaced is never used again.
type OpBinding struct {
	CPOrigin   string
	MachineID  string
	KeyVersion uint32
	Epoch      uint32
}

func (b OpBinding) encode(dst []byte) ([]byte, error) {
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
	if b.Epoch == 0 {
		return nil, fieldErr("epoch", "must be at least 1")
	}
	return appendU32(appendU32(dst, b.KeyVersion), b.Epoch), nil
}

// One key per direction and binding: a reply cannot be opened as a request, nor either for
// another machine, control plane or machine key.
func (s MachineSecret) aead(info string, b OpBinding) (cipher.AEAD, error) {
	in, err := b.encode(appendDomain(nil, info))
	if err != nil {
		return nil, err
	}
	key, err := hkdf.Key(sha256.New, s[:], nil, string(in), 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func pad(plain []byte, size int) ([]byte, error) {
	if len(plain) > size-4 {
		return nil, fieldErr("document", "longer than %d bytes", size-4)
	}
	out := make([]byte, size)
	binary.BigEndian.PutUint32(out, uint32(len(plain)))
	copy(out[4:], plain)
	return out, nil
}

// Strict: the length fits and every byte after the document is zero.
func unpad(p []byte) ([]byte, error) {
	if len(p) < 4 {
		return nil, ErrOpSealed
	}
	n := binary.BigEndian.Uint32(p)
	if uint64(n) > uint64(len(p)-4) {
		return nil, ErrOpSealed
	}
	var rest byte
	for _, c := range p[4+n:] {
		rest |= c
	}
	if rest != 0 {
		return nil, ErrOpSealed
	}
	return p[4 : 4+n], nil
}

func sealWith(a cipher.AEAD, nonce, plain, aad []byte) []byte {
	out := append(make([]byte, 0, len(nonce)+len(plain)+a.Overhead()), nonce...)
	return a.Seal(out, nonce, plain, aad)
}

func randomNonce() ([]byte, error) {
	n := make([]byte, opNonceLen)
	_, err := rand.Read(n)
	return n, err
}

// The bytes the browser sends and the control plane relays: nonce ‖ AES-256-GCM of the padded
// document.
func (s MachineSecret) SealRequest(b OpBinding, doc []byte) ([]byte, error) {
	nonce, err := randomNonce()
	if err != nil {
		return nil, err
	}
	return s.SealRequestWith(b, nonce, doc)
}

// For the vectors only. Never reuse a nonce.
func (s MachineSecret) SealRequestWith(b OpBinding, nonce, doc []byte) ([]byte, error) {
	a, err := s.aead(opArgsInfo, b)
	if err != nil {
		return nil, err
	}
	p, err := pad(doc, OpArgsPadded)
	if err != nil {
		return nil, err
	}
	return sealWith(a, nonce, p, nil), nil
}

func (s MachineSecret) OpenRequest(b OpBinding, sealed []byte) ([]byte, error) {
	if len(sealed) != OpRequestLen {
		return nil, ErrOpSealed
	}
	a, err := s.aead(opArgsInfo, b)
	if err != nil {
		return nil, err
	}
	p, err := a.Open(nil, sealed[:opNonceLen], sealed[opNonceLen:], nil)
	if err != nil {
		return nil, ErrOpSealed
	}
	return unpad(p)
}

// A reply opens only for the request it answers.
func (s MachineSecret) SealReply(b OpBinding, request, reply []byte) ([]byte, error) {
	nonce, err := randomNonce()
	if err != nil {
		return nil, err
	}
	return s.SealReplyWith(b, nonce, request, reply)
}

// For the vectors only. Never reuse a nonce.
func (s MachineSecret) SealReplyWith(b OpBinding, nonce, request, reply []byte) ([]byte, error) {
	a, err := s.aead(opReplyInfo, b)
	if err != nil {
		return nil, err
	}
	p, err := pad(reply, OpReplyPadded)
	if err != nil {
		return nil, err
	}
	rh := RequestHash(request)
	return sealWith(a, nonce, p, rh[:]), nil
}

func (s MachineSecret) OpenReply(b OpBinding, request, sealed []byte) ([]byte, error) {
	if len(sealed) != OpReplyLen {
		return nil, ErrOpSealed
	}
	a, err := s.aead(opReplyInfo, b)
	if err != nil {
		return nil, err
	}
	rh := RequestHash(request)
	p, err := a.Open(nil, sealed[:opNonceLen], sealed[opNonceLen:], rh[:])
	if err != nil {
		return nil, ErrOpSealed
	}
	return unpad(p)
}

// What a browser signs for one operation: the exact sealed bytes, where they go, under which
// roster head, and the counter that makes them usable once.
type OpProof struct {
	OpBinding
	RequestHash [32]byte
	Device      DeviceID
	RosterSeq   uint32
	RosterHead  [32]byte
	Counter     uint64
}

func (m OpProof) Encode() ([]byte, error) {
	b, err := m.OpBinding.encode(appendDomain(make([]byte, 0, 256), DomainOpDevice))
	if err != nil {
		return nil, err
	}
	b = append(b, m.RequestHash[:]...)
	b = append(b, m.Device[:]...)
	b = appendU32(b, m.RosterSeq)
	b = append(b, m.RosterHead[:]...)
	return binary.BigEndian.AppendUint64(b, m.Counter), nil
}

// Which proof a reply answers: the browser's key and the counter it proved with.
type ReplyTo struct {
	Device  DeviceID
	Counter uint64
}

// What the machine signs over a sealed reply: the request it answers, the proof that sent it and
// the reply's bytes, so a relay can neither forge an answer nor move one to another request or
// another sending of it.
func SealedReplyMessage(b OpBinding, request []byte, to ReplyTo, sealed []byte) ([]byte, error) {
	m, err := b.encode(appendDomain(make([]byte, 0, 256), DomainSealedReply))
	if err != nil {
		return nil, err
	}
	rh := RequestHash(request)
	sh := sha256.Sum256(sealed)
	m = append(append(m, rh[:]...), to.Device[:]...)
	m = binary.BigEndian.AppendUint64(m, to.Counter)
	return append(m, sh[:]...), nil
}

func VerifySealedReply(machineKey []byte, b OpBinding, request []byte, to ReplyTo, sealed, sig []byte) bool {
	if len(machineKey) != ed25519.PublicKeySize || len(sig) != ed25519.SignatureSize {
		return false
	}
	m, err := SealedReplyMessage(b, request, to, sealed)
	return err == nil && ed25519.Verify(machineKey, m, sig)
}

// A browser's counter as the machine remembers it: the highest value taken, and which of the
// OpCounterWindow values up to it were (bit i is max - i). RFC 4303 §3.4.3.
type OpCounter struct {
	Max    uint64 `json:"max"`
	Window uint64 `json:"window"`
}

// The counter after taking c, and whether c may be taken: never zero, never one seen, never one
// older than the window.
func (w OpCounter) Take(c uint64) (OpCounter, bool) {
	if c == 0 {
		return w, false
	}
	if c > w.Max {
		shift := c - w.Max
		next := OpCounter{Max: c, Window: 1}
		if shift < OpCounterWindow {
			next.Window = w.Window<<shift | 1
		}
		return next, true
	}
	d := w.Max - c
	if d >= OpCounterWindow || w.Window&(1<<d) != 0 {
		return w, false
	}
	w.Window |= 1 << d
	return w, true
}

// Whether c is below the window, so that no later counter at or under it can ever be taken: a
// browser whose count went back, from a profile restored from a backup, needs to be told where
// the machine's is to operate again.
func (w OpCounter) Behind(c uint64) bool {
	return c < w.Max && w.Max-c >= OpCounterWindow
}
