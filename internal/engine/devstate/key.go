// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package devstate

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"

	"github.com/lem-app/lem/internal/protocol"
)

const KeyFile = "identity.key"

type DeviceKey struct {
	priv ed25519.PrivateKey
	pub  [32]byte
}

// Checked as the CP checks it at enrollment, so a broken generator fails here first.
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

func (k *DeviceKey) Public() [32]byte { return k.pub }

func (k *DeviceKey) Sign(msg []byte) []byte { return ed25519.Sign(k.priv, msg) }

func (k *DeviceKey) Fingerprint() string {
	fp, _ := protocol.HumanFingerprint(k.pub[:]) // 32 bytes, cannot fail
	return fp
}

func (d *Dir) SaveKey(k *DeviceKey) error {
	der, err := x509.MarshalPKCS8PrivateKey(k.priv)
	if err != nil {
		return fmt.Errorf("devstate: %w", err)
	}
	return d.WriteFile(KeyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
}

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

// LabelsKeyFile holds the machine's labels key: 32 random bytes the engine seals its resources'
// labels under, so the control plane relays names it cannot read. Kept as the device key is.
const LabelsKeyFile = "labels.key"

// Made at the first start that finds none, and kept from then on: a new key would leave every
// browser that holds the old one unable to read a name.
func (d *Dir) LabelsKey() ([]byte, error) {
	b, err := d.ReadFile(LabelsKeyFile, protocol.LabelsKeyLen)
	if err == nil {
		if len(b) != protocol.LabelsKeyLen {
			return nil, fmt.Errorf("devstate: %s: %d bytes, want %d", LabelsKeyFile, len(b), protocol.LabelsKeyLen)
		}
		return b, nil
	}
	if !errors.Is(err, ErrNotExist) {
		return nil, err
	}
	k := make([]byte, protocol.LabelsKeyLen)
	if _, err := rand.Read(k); err != nil {
		return nil, fmt.Errorf("devstate: labels key: %w", err)
	}
	if err := d.WriteFile(LabelsKeyFile, k); err != nil {
		return nil, err
	}
	return k, nil
}
