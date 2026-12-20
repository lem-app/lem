// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A browser's device key and its roster of one, for tests that play the browser.
package devicetest

import (
	"crypto/ecdsa"
	"crypto/rand"
	"sync"

	"github.com/lem-app/lem/internal/protocol"
)

type Device struct {
	Key     *ecdsa.PrivateKey
	Pub     []byte
	ID      protocol.DeviceID
	Genesis protocol.RosterEntry
	Head    protocol.RosterHead

	mu     sync.Mutex
	pinned *protocol.RosterHead
}

// The device and the roster it starts; pinned as a machine would after lem approve.
func New() *Device {
	key, pub, err := protocol.GenerateP256()
	if err != nil {
		panic(err)
	}
	var root [32]byte
	if _, err := rand.Read(root[:]); err != nil {
		panic(err)
	}
	e, err := protocol.NewRosterGenesis(rand.Reader, key, root)
	if err != nil {
		panic(err)
	}
	head, err := protocol.VerifyGenesis(e)
	if err != nil {
		panic(err)
	}
	d := &Device{Key: key, Pub: pub, ID: protocol.DeviceID(e.By), Genesis: e, Head: head}
	d.pinned = &d.Head
	return d
}

// Pin sets what RosterHead answers; nil is a machine nobody approved.
func (d *Device) Pin(h *protocol.RosterHead) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.pinned = h
}

func (d *Device) RosterHead() (protocol.RosterHead, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.pinned == nil {
		return protocol.RosterHead{}, false
	}
	return *d.pinned, true
}

func (d *Device) Sign(m protocol.DeviceProof) protocol.DeviceEvidence {
	msg, err := m.Encode()
	if err != nil {
		panic(err)
	}
	sig, err := protocol.SignP256(rand.Reader, d.Key, msg)
	if err != nil {
		panic(err)
	}
	return protocol.DeviceEvidence{Device: m.Device, Signature: sig, RosterSeq: m.RosterSeq, RosterHead: m.RosterHead}
}

// The proof a lease's connection needs from this browser.
func (d *Device) Prove(l *protocol.ConnectionLease) protocol.DeviceEvidence {
	return d.Sign(l.DeviceProof(d.ID, d.Head))
}
