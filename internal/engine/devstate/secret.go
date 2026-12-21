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
	// The roster it was made for.
	For SecretMark `json:"for"`
}

// What of the roster a secret was made for: every browser the roster held then may hold it. A
// removal moves the account's epoch and lem approve --replace the count of replaces, and either
// needs a secret made after it.
type SecretMark struct {
	AccountEpoch uint32 `json:"ae"`
	Replaces     uint32 `json:"pn"`
}

// Whether a secret made for m was made before what n records.
func (m SecretMark) Before(n SecretMark) bool {
	return m.Replaces < n.Replaces || (m.Replaces == n.Replaces && m.AccountEpoch < n.AccountEpoch)
}

// Made once, under the roster's lock, so the engine and lem approve, which may both be first,
// end up with the same one.
func (d *Dir) MachineSecret() (protocol.MachineSecret, uint32, error) {
	unlock, err := d.LockTrust()
	if err != nil {
		return protocol.MachineSecret{}, 0, err
	}
	defer unlock()
	s, epoch, _, err := d.readSecret()
	if errors.Is(err, ErrNotExist) {
		return d.newSecret(1, SecretMark{})
	}
	return s, epoch, err
}

// The secret for the roster m describes: the one held, or a new one with the next epoch when the
// one held was made before m. The engine asks at start and whenever the roster file changed, so
// a removal or replace written by a process that stopped before its new secret is caught up.
func (d *Dir) SecretFor(m SecretMark) (protocol.MachineSecret, uint32, error) {
	unlock, err := d.LockTrust()
	if err != nil {
		return protocol.MachineSecret{}, 0, err
	}
	defer unlock()
	return d.SecretForLocked(m)
}

// SecretFor, with the roster's lock held by the caller. A roster that drops a browser is written
// after this, never before: a failure between the two leaves a new secret with the old roster, and
// browsers ask for it again, never the old secret with the new roster, which the dropped browser
// holds.
func (d *Dir) SecretForLocked(m SecretMark) (protocol.MachineSecret, uint32, error) {
	s, epoch, made, err := d.readSecret()
	switch {
	case errors.Is(err, ErrNotExist):
		return d.newSecret(1, m)
	case err != nil:
		return protocol.MachineSecret{}, 0, err
	case made.Before(m):
		return d.newSecret(epoch+1, m)
	}
	return s, epoch, nil
}

// A new secret with the next epoch, for a fresh enrolment: no browser can seal for this machine
// again. The caller holds the roster's lock.
func (d *Dir) ReplaceMachineSecret() (uint32, error) {
	_, epoch, _, err := d.readSecret()
	if err != nil && !errors.Is(err, ErrNotExist) {
		return 0, err
	}
	_, next, err := d.newSecret(epoch+1, SecretMark{})
	return next, err
}

func (d *Dir) readSecret() (protocol.MachineSecret, uint32, SecretMark, error) {
	b, err := d.ReadFile(SecretFile, 256)
	if err != nil {
		return protocol.MachineSecret{}, 0, SecretMark{}, err
	}
	var f secretFile
	if json.Unmarshal(b, &f) != nil || f.Epoch == 0 {
		return protocol.MachineSecret{}, 0, SecretMark{}, fmt.Errorf("devstate: %s: not a secret and its epoch", SecretFile)
	}
	raw, derr := protocol.DecodeBase64URL(f.KM)
	if derr != nil || len(raw) != protocol.MachineSecretLen || protocol.MachineSecret(raw) == (protocol.MachineSecret{}) {
		return protocol.MachineSecret{}, 0, SecretMark{}, fmt.Errorf("devstate: %s: not 32 bytes in base64url", SecretFile)
	}
	return protocol.MachineSecret(raw), f.Epoch, f.For, nil
}

func (d *Dir) newSecret(epoch uint32, m SecretMark) (protocol.MachineSecret, uint32, error) {
	s, err := protocol.NewMachineSecret()
	if err != nil {
		return protocol.MachineSecret{}, 0, fmt.Errorf("devstate: %w", err)
	}
	b, err := json.Marshal(secretFile{Epoch: epoch, KM: protocol.EncodeBase64URL(s[:]), For: m})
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
