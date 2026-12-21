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
// a browser on its roster that asked for it, so the control plane never holds it.
const SecretFile = "machine.secret"

type secretFile struct {
	Epoch uint32 `json:"epoch"`
	KM    string `json:"km"`
}

// Made once, under the roster's lock, so the engine and lem approve, which may both be first,
// end up with the same one.
func (d *Dir) MachineSecret() (protocol.MachineSecret, uint32, error) {
	unlock, err := d.LockTrust()
	if err != nil {
		return protocol.MachineSecret{}, 0, err
	}
	defer unlock()
	s, epoch, err := d.readSecret()
	if errors.Is(err, ErrNotExist) {
		return d.newSecret(1)
	}
	return s, epoch, err
}

// A new secret with the next epoch, for a roster that replaces every browser: none of them can
// seal for this machine again. The caller holds the roster's lock.
func (d *Dir) ReplaceMachineSecret() (uint32, error) {
	_, next, err := d.NextMachineSecret()
	return next, err
}

// ReplaceMachineSecret, and the new secret.
func (d *Dir) NextMachineSecret() (protocol.MachineSecret, uint32, error) {
	_, epoch, err := d.readSecret()
	if err != nil && !errors.Is(err, ErrNotExist) {
		return protocol.MachineSecret{}, 0, err
	}
	return d.newSecret(epoch + 1)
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

func (d *Dir) newSecret(epoch uint32) (protocol.MachineSecret, uint32, error) {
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

// Browser id's counter as the roster's file has it: zero for one that took none.
func (d *Dir) CounterNow(machineID string, id protocol.DeviceID) (protocol.OpCounter, error) {
	unlock, err := d.LockTrust()
	if err != nil {
		return protocol.OpCounter{}, err
	}
	defer unlock()
	t, err := d.LoadTrust()
	if err != nil {
		return protocol.OpCounter{}, err
	}
	if t.MachineID != machineID {
		return protocol.OpCounter{}, errors.New("devstate: the roster was pinned for another enrollment")
	}
	return t.Ctr[protocol.EncodeBase64URL(id[:])], nil
}

// Takes counter c of browser id on the roster's file, under its lock: true only when c was never
// taken and is not below the window, and only once the file with c taken is on disk.
func (d *Dir) TakeCounter(machineID string, id protocol.DeviceID, c uint64) (bool, error) {
	unlock, err := d.LockTrust()
	if err != nil {
		return false, err
	}
	defer unlock()
	t, err := d.LoadTrust()
	if err != nil {
		return false, err
	}
	if t.MachineID != machineID {
		return false, errors.New("devstate: the roster was pinned for another enrollment")
	}
	k := protocol.EncodeBase64URL(id[:])
	if _, had := t.Ctr[k]; !had && len(t.Ctr) >= maxCounters {
		return false, errors.New("devstate: no room for another browser's counter")
	}
	next, ok := t.Ctr[k].Take(c)
	if !ok {
		return false, nil
	}
	if t.Ctr == nil {
		t.Ctr = map[string]protocol.OpCounter{}
	}
	t.Ctr[k] = next
	if err := d.SaveTrust(t); err != nil {
		return false, err
	}
	return true, nil
}
