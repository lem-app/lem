// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"io"
)

// The account key, sealed to one member's box key: ep[65] ‖ AES-256-GCM(A), the key and nonce the
// 44 bytes of HKDF-SHA-256(ECDH(e, box), salt ep ‖ box, info DomainRosterBox ‖ 0x00 ‖ root ‖
// u32 epoch ‖ to). A machine never opens one; browsers seal and open them. Here for the tests and
// the vectors, which play browsers.
const DomainRosterBox = "lem-roster-box-v1"

func rosterBoxAEAD(z, ep, box []byte, root [32]byte, epoch uint32, to DeviceID) (cipher.AEAD, []byte, error) {
	info := string(append(append(append(append([]byte(DomainRosterBox), 0), root[:]...), be32(epoch)...), to[:]...))
	okm, err := hkdf.Key(sha256.New, z, append(append([]byte(nil), ep...), box...), info, 44)
	if err != nil {
		return nil, nil, err
	}
	block, err := aes.NewCipher(okm[:32])
	if err != nil {
		return nil, nil, err
	}
	g, err := cipher.NewGCM(block)
	return g, okm[32:], err
}

func be32(v uint32) []byte { return []byte{byte(v >> 24), byte(v >> 16), byte(v >> 8), byte(v)} }

// The ephemeral key from random's bytes, so a fixed source seals the same box every time.
func ephemeralP256(random io.Reader) (*ecdh.PrivateKey, error) {
	if random == nil {
		random = rand.Reader
	}
	for range 16 {
		var b [32]byte
		if _, err := io.ReadFull(random, b[:]); err != nil {
			return nil, err
		}
		if k, err := ecdh.P256().NewPrivateKey(b[:]); err == nil {
			return k, nil
		}
	}
	return nil, errors.New("protocol: no ephemeral key")
}

func SealRosterBox(random io.Reader, a [32]byte, d RosterDevice, root [32]byte, epoch uint32) (RosterBox, error) {
	rp, err := ecdh.P256().NewPublicKey(d.Box[:])
	if err != nil {
		return RosterBox{}, err
	}
	e, err := ephemeralP256(random)
	if err != nil {
		return RosterBox{}, err
	}
	z, err := e.ECDH(rp)
	if err != nil {
		return RosterBox{}, err
	}
	ep := e.PublicKey().Bytes()
	g, nonce, err := rosterBoxAEAD(z, ep, d.Box[:], root, epoch, d.ID())
	if err != nil {
		return RosterBox{}, err
	}
	return RosterBox{To: d.ID(), Sealed: g.Seal(append([]byte(nil), ep...), nonce, a[:], nil)}, nil
}

func OpenRosterBox(box *ecdh.PrivateKey, b RosterBox, root [32]byte, epoch uint32) ([32]byte, error) {
	if len(b.Sealed) < 65+16 {
		return [32]byte{}, ErrRoster
	}
	ep := b.Sealed[:65]
	pub, err := ecdh.P256().NewPublicKey(ep)
	if err != nil {
		return [32]byte{}, err
	}
	z, err := box.ECDH(pub)
	if err != nil {
		return [32]byte{}, err
	}
	g, nonce, err := rosterBoxAEAD(z, ep, box.PublicKey().Bytes(), root, epoch, b.To)
	if err != nil {
		return [32]byte{}, err
	}
	a, err := g.Open(nil, nonce, b.Sealed[65:], nil)
	if err != nil || len(a) != 32 {
		return [32]byte{}, ErrRoster
	}
	return [32]byte(a), nil
}

// The account key boxed to each of to.
func sealRosterBoxes(random io.Reader, a [32]byte, to []RosterDevice, root [32]byte, epoch uint32) ([]RosterBox, error) {
	out := make([]RosterBox, 0, len(to))
	for _, d := range to {
		b, err := SealRosterBox(random, a, d, root, epoch)
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, nil
}
