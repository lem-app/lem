// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"

	"github.com/lem-app/lem/internal/protocol"
)

const (
	DomainNamesKeyID = "lem-lock-names-key-id-v1"
	// What the owner calls a passkey: DomainName is of the code a person compares it by.
	DomainLabel = "lem-lock-passkey-label-v1"

	labelNonce  = 12
	labelPadded = 64
	// SealedNameLen is a sealed name's length, whatever the name's.
	SealedNameLen = labelNonce + labelPadded + 16

	// usb 1, nfc 2, ble 4, smart-card 8, hybrid 16, internal 32.
	maxTransports = 1<<6 - 1
)

// NamesKeyID is what a state holds of the key that seals its passkeys' names, so that nobody can
// pass off another.
func NamesKeyID(lockID, key [32]byte) [32]byte {
	var w writer
	w.tag(DomainNamesKeyID)
	w.fixed(lockID)
	w.fixed(key)
	return sha256.Sum256(w.b)
}

// labelData binds a sealed name to its lock and passkey, so that it opens beside no other.
func (p Passkey) labelData(lockID [32]byte) []byte {
	var w writer
	w.tag(DomainLabel)
	w.fixed(lockID)
	w.bytes(p.CredentialID)
	w.u32(uint32(p.Algorithm))
	w.bytes(p.PublicKey)
	return w.b
}

// Label is what the owner calls a passkey, empty when it has no name or one that must not be shown.
// The machine took it unread: whoever signs may have sealed anything.
func (p Passkey) Label(lockID, key [32]byte) string {
	if len(p.SealedName) != SealedNameLen {
		return ""
	}
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return ""
	}
	g, err := cipher.NewGCM(block)
	if err != nil {
		return ""
	}
	b, err := g.Open(nil, p.SealedName[:labelNonce], p.SealedName[labelNonce:], p.labelData(lockID))
	if err != nil {
		return ""
	}
	name := string(bytes.TrimRight(b, "\x00"))
	if !ValidLabel(name) {
		return ""
	}
	return name
}

// ValidLabel is stricter than a terminal's name: a person picks the passkey to remove by it, so two
// must not look the same for a space.
func ValidLabel(s string) bool {
	if !protocol.ValidLabel(s) || !protocol.ShowsText(s) {
		return false
	}
	space := true
	for _, r := range s {
		if protocol.SpaceText(r) && space {
			return false
		}
		space = protocol.SpaceText(r)
	}
	return !space
}
