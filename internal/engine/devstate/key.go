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

package devstate

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"fmt"

	"github.com/lem-app/lem/internal/protocol"
)

// KeyFile holds the device key: PKCS#8 in a PEM "PRIVATE KEY" block,
// mode 0600, checked on every load (ADR-0002 §3, N-14).
const KeyFile = "identity.key"

// DeviceKey is the machine's Ed25519 credential (ADR-0002 §7). There is no
// bearer secret beside it and it never expires.
type DeviceKey struct {
	priv ed25519.PrivateKey
	pub  [32]byte
}

// GenerateKey makes a new device key. The public key is checked as the CP
// will check it at enrollment: canonical and of prime order (ADR-0002 §5).
// A key derived from a clamped scalar always is; the check is the same one
// every party applies, so a broken generator fails here first.
func GenerateKey() (*DeviceKey, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("devstate: generate key: %w", err)
	}
	return newDeviceKey(priv)
}

func newDeviceKey(priv ed25519.PrivateKey) (*DeviceKey, error) {
	pub, ok := priv.Public().(ed25519.PublicKey)
	if !ok {
		return nil, fmt.Errorf("devstate: not an Ed25519 key")
	}
	if err := protocol.ValidatePublicKey(pub); err != nil {
		return nil, fmt.Errorf("devstate: device key: %w", err)
	}
	k := &DeviceKey{priv: priv}
	copy(k.pub[:], pub)
	return k, nil
}

// Public is the raw 32-byte public key.
func (k *DeviceKey) Public() [32]byte { return k.pub }

// Sign is Ed25519 over msg, one of the ADR-0002 §5 layouts.
func (k *DeviceKey) Sign(msg []byte) []byte { return ed25519.Sign(k.priv, msg) }

// Fingerprint is the human fingerprint shown at enrollment (§5).
func (k *DeviceKey) Fingerprint() string {
	fp, _ := protocol.HumanFingerprint(k.pub[:]) // 32 bytes, cannot fail
	return fp
}

// SaveKey writes identity.key durably, mode 0600.
func (d *Dir) SaveKey(k *DeviceKey) error {
	der, err := x509.MarshalPKCS8PrivateKey(k.priv)
	if err != nil {
		return fmt.Errorf("devstate: %w", err)
	}
	return d.WriteFile(KeyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
}

// LoadKey reads identity.key. It refuses a file with any group or other
// permission bit (0644 included), a symlink, a file owned by another UID,
// anything but exactly one PKCS#8 Ed25519 key, and a public key that is
// not of prime order.
func (d *Dir) LoadKey() (*DeviceKey, error) {
	b, err := d.ReadFile(KeyFile, 4<<10)
	if err != nil {
		return nil, err
	}
	block, rest := pem.Decode(b)
	if block == nil || block.Type != "PRIVATE KEY" || len(block.Headers) != 0 || len(rest) != 0 {
		return nil, fmt.Errorf("devstate: %s: not one PEM PRIVATE KEY block", KeyFile)
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("devstate: %s: %w", KeyFile, err)
	}
	priv, ok := key.(ed25519.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("devstate: %s: not an Ed25519 key", KeyFile)
	}
	return newDeviceKey(priv)
}
