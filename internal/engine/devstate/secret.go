// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package devstate

import (
	"errors"
	"fmt"

	"github.com/lem-app/lem/internal/protocol"
)

// K_m, the machine's secret: what a browser seals an operation for this machine under and opens
// its replies with. It leaves the machine only inside lem approve's sealed hello, so the control
// plane never holds it.
const SecretFile = "machine.secret"

// Made once, under the roster's lock, so the engine and lem approve, which may both be first,
// end up with the same one.
func (d *Dir) MachineSecret() (protocol.MachineSecret, error) {
	unlock, err := d.LockTrust()
	if err != nil {
		return protocol.MachineSecret{}, err
	}
	defer unlock()
	b, err := d.ReadFile(SecretFile, 256)
	switch {
	case err == nil:
		raw, derr := protocol.DecodeBase64URL(string(b))
		if derr != nil || len(raw) != protocol.MachineSecretLen || protocol.MachineSecret(raw) == (protocol.MachineSecret{}) {
			return protocol.MachineSecret{}, fmt.Errorf("devstate: %s: not 32 bytes in base64url", SecretFile)
		}
		return protocol.MachineSecret(raw), nil
	case !errors.Is(err, ErrNotExist):
		return protocol.MachineSecret{}, err
	}
	s, err := protocol.NewMachineSecret()
	if err != nil {
		return protocol.MachineSecret{}, fmt.Errorf("devstate: %w", err)
	}
	if err := d.WriteFile(SecretFile, []byte(protocol.EncodeBase64URL(s[:]))); err != nil {
		return protocol.MachineSecret{}, err
	}
	return s, nil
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
