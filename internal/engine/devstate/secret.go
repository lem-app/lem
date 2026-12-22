// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package devstate

import (
	"encoding/json"
	"errors"
	"fmt"

	"github.com/lem-app/lem/internal/protocol"
)

// K_m, the machine's secret: what a browser seals an operation for this machine under and opens
// its replies with, and which of the machine's secrets it is. It leaves the machine only sealed to
// a key the owner's permit names, so what the control plane relays and stores does not hold it. The
// control plane signs that permit: one that cheats could name a key of its own and be given it.
const SecretFile = "machine.secret"

type secretFile struct {
	Epoch uint32 `json:"epoch"`
	KM    string `json:"km"`
}

// Made the first time the engine needs it, and kept: an engine updated from one that had none
// makes it on its first start, with nothing asked of anyone.
func (d *Dir) MachineSecret() (protocol.MachineSecret, uint32, error) {
	s, epoch, err := d.readSecret()
	if errors.Is(err, ErrNotExist) {
		return d.NewMachineSecret(1)
	}
	return s, epoch, err
}

func (d *Dir) readSecret() (protocol.MachineSecret, uint32, error) {
	b, err := d.ReadFile(SecretFile, 256)
	if err != nil {
		return protocol.MachineSecret{}, 0, err
	}
	var f secretFile
	if json.Unmarshal(b, &f) != nil || f.Epoch == 0 {
		return protocol.MachineSecret{}, 0, fmt.Errorf("devstate: %s: not a secret and its epoch", SecretFile)
	}
	raw, derr := protocol.DecodeBase64URL(f.KM)
	if derr != nil || len(raw) != protocol.MachineSecretLen || protocol.MachineSecret(raw) == (protocol.MachineSecret{}) {
		return protocol.MachineSecret{}, 0, fmt.Errorf("devstate: %s: not 32 bytes in base64url", SecretFile)
	}
	return protocol.MachineSecret(raw), f.Epoch, nil
}

// NewMachineSecret makes the secret of that epoch in place of any before it.
func (d *Dir) NewMachineSecret(epoch uint32) (protocol.MachineSecret, uint32, error) {
	s, err := protocol.NewMachineSecret()
	if err != nil {
		return protocol.MachineSecret{}, 0, fmt.Errorf("devstate: %w", err)
	}
	b, err := json.Marshal(secretFile{Epoch: epoch, KM: protocol.EncodeBase64URL(s[:])})
	if err != nil {
		return protocol.MachineSecret{}, 0, err
	}
	if err := d.WriteFile(SecretFile, b); err != nil {
		return protocol.MachineSecret{}, 0, err
	}
	return s, epoch, nil
}
