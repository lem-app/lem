// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"io"
)

// The names of an account's terminals, apps and machines are sealed by its machines and browsers,
// and the control plane keeps what it cannot read. A machine seals its own names under N_m, a key
// made from its secret K_m; the browsers keep N_m for each machine, so an offline machine's names
// open too (account.go). A control plane that cheats could still obtain K_m (secret.go), and with
// it every name: this keeps out one that only stores and relays.

const (
	nameKeyInfo = "lem-names-v1"
	nameAD      = "lem-sealed-name-v1"

	NameKeyLen = 32
	// Every name is padded to the longest there is, so its length is not shown.
	namePadded    = maxLabel
	SealedNameLen = opNonceLen + namePadded + opTagLen
)

// The one error for anything that does not open. Why is nobody's to learn: not the control
// plane's, which chose the bytes.
var ErrNames = errors.New("protocol: sealed names do not open")

// Whose names: one account at one control plane.
type Account struct {
	CPOrigin string
	ID       string
}

// Which of an account's machines, and which of the secrets it has had.
type MachineRef struct {
	MachineID  string
	KeyVersion uint32
	Epoch      uint32
}

func (a Account) binding(m MachineRef) OpBinding {
	return OpBinding{CPOrigin: a.CPOrigin, MachineID: m.MachineID, KeyVersion: m.KeyVersion, Epoch: m.Epoch}
}

func (a Account) encode(dst []byte) ([]byte, error) {
	if err := ValidateOrigin(a.CPOrigin); err != nil {
		return nil, err
	}
	dst, err := appendStr16(dst, "cp_origin", a.CPOrigin)
	if err != nil {
		return nil, err
	}
	return appendStr16(dst, "account", a.ID)
}

func (m MachineRef) encode(dst []byte) ([]byte, error) {
	if m.KeyVersion == 0 || m.Epoch == 0 {
		return nil, fieldErr("machine", "key_version and epoch must be at least 1")
	}
	dst, err := appendStr16(dst, "machine_id", m.MachineID)
	if err != nil {
		return nil, err
	}
	return appendU32(appendU32(dst, m.KeyVersion), m.Epoch), nil
}

// N_m: opens and seals the names of one machine, and nothing else the machine's secret does.
type NameKey [NameKeyLen]byte

func (s MachineSecret) NameKey(a Account, m MachineRef) (NameKey, error) {
	in, err := a.binding(m).encode(appendDomain(nil, nameKeyInfo))
	if err != nil {
		return NameKey{}, err
	}
	k, err := hkdf.Key(sha256.New, s[:], nil, string(in), NameKeyLen)
	if err != nil {
		return NameKey{}, err
	}
	return NameKey(k), nil
}

func gcm(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// What a name is of. A host name is of the machine itself: its id is the machine's.
type NameKind string

const (
	NameTerminal NameKind = "terminal"
	NameApp      NameKind = "app"
	NameHost     NameKind = "host"
	NameService  NameKind = "service"
	// The two names of a service this machine uses on another, as one: LinkName.
	NameLink NameKind = "link"
)

// LinkName splits one way, for neither name has a slash.
func LinkName(machine, service string) string { return machine + "/" + service }

// Seals and opens the names of one machine of one account.
type Names struct {
	a  cipher.AEAD
	ad []byte
}

func (k NameKey) Names(a Account, m MachineRef) (*Names, error) {
	ad, err := a.encode(appendDomain(nil, nameAD))
	if err != nil {
		return nil, err
	}
	if ad, err = m.encode(ad); err != nil {
		return nil, err
	}
	g, err := gcm(k[:])
	if err != nil {
		return nil, err
	}
	return &Names{a: g, ad: ad}, nil
}

// The resource is bound in, so the control plane, which holds every name, cannot show one as
// another's.
func (n *Names) data(kind NameKind, id string) ([]byte, error) {
	switch kind {
	case NameTerminal, NameApp, NameHost, NameService, NameLink:
	default:
		return nil, fieldErr("kind", "not one that has a name")
	}
	ad, err := appendStr16(bytes.Clone(n.ad), "kind", string(kind))
	if err != nil {
		return nil, err
	}
	return appendStr16(ad, "id", id)
}

// A nonce is random, so one key seals at most 2^32 names (NIST SP 800-38D, 8.3). Seal a name when
// it is given or changed and keep the result; never once per message sent. r supplies the nonce:
// nil, except in the vectors.
func (n *Names) Seal(r io.Reader, kind NameKind, id, name string) (string, error) {
	if !ValidLabel(name) {
		return "", fieldErr("name", "must be a label")
	}
	ad, err := n.data(kind, id)
	if err != nil {
		return "", err
	}
	// A label holds no NUL, so zeros pad it with nothing to say where it ends.
	p := make([]byte, namePadded)
	copy(p, name)
	b, err := sealNonce(r, n.a, p, ad)
	if err != nil {
		return "", err
	}
	return EncodeBase64URL(b), nil
}

func (n *Names) Open(kind NameKind, id, sealed string) (string, error) {
	ad, err := n.data(kind, id)
	if err != nil {
		return "", ErrNames
	}
	b, err := decodeBase64URLN(sealed, SealedNameLen)
	if err != nil {
		return "", ErrNames
	}
	p, err := n.a.Open(nil, b[:opNonceLen], b[opNonceLen:], ad)
	if err != nil {
		return "", ErrNames
	}
	name := string(bytes.TrimRight(p, "\x00"))
	if !ValidLabel(name) {
		return "", ErrNames
	}
	return name, nil
}

func sealNonce(r io.Reader, a cipher.AEAD, plain, ad []byte) ([]byte, error) {
	if r == nil {
		r = rand.Reader
	}
	nonce := make([]byte, opNonceLen)
	if _, err := io.ReadFull(r, nonce); err != nil {
		return nil, err
	}
	return sealWith(a, nonce, plain, ad), nil
}
