// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A browser's device key and its roster, for tests that play the browser.
package devicetest

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"

	"github.com/lem-app/lem/internal/protocol"
)

type Device struct {
	Key     *ecdsa.PrivateKey
	Pub     []byte
	ID      protocol.DeviceID
	Genesis protocol.RosterEntry
	// The roster as this browser holds it.
	Chain []protocol.RosterEntry
	Head  protocol.RosterHead
	// What a machine that approved this browser holds: a verifier's Devices.
	*protocol.PinnedRoster
}

// The device and the roster it starts; pinned as a machine would after lem approve.
func New() *Device {
	d := NewKey()
	var root [32]byte
	if _, err := rand.Read(root[:]); err != nil {
		panic(err)
	}
	e, err := protocol.NewRosterGenesis(rand.Reader, d.Key, root)
	if err != nil {
		panic(err)
	}
	head, err := protocol.VerifyGenesis(e)
	if err != nil {
		panic(err)
	}
	d.Genesis, d.Chain, d.Head = e, []protocol.RosterEntry{e}, head
	if err := d.Pin(d.Chain); err != nil {
		panic(err)
	}
	return d
}

// A key on no roster yet: a browser before another adds it.
func NewKey() *Device {
	key, pub, err := protocol.GenerateP256()
	if err != nil {
		panic(err)
	}
	id, _ := protocol.DeviceIDOf(pub)
	return &Device{Key: key, Pub: pub, ID: id, PinnedRoster: &protocol.PinnedRoster{}}
}

// d adds n to its roster; both then hold the longer chain. What machines hold is unchanged.
func (d *Device) Add(n *Device) protocol.RosterEntry {
	e, err := protocol.NewRosterAdd(rand.Reader, d.Key, d.Head, protocol.RosterDevice{Sig: [protocol.P256PublicKeyLen]byte(n.Pub)})
	if err != nil {
		panic(err)
	}
	head, err := protocol.ExtendRoster(d.Head, []protocol.RosterEntry{e})
	if err != nil {
		panic(err)
	}
	d.Chain, d.Head = append(append([]protocol.RosterEntry(nil), d.Chain...), e), head
	n.Genesis, n.Chain, n.Head = d.Genesis, d.Chain, head
	return e
}

// d removes n from its roster; d then holds the longer chain. Neither browser has a box key, so
// the entry carries no box. What machines hold is unchanged.
func (d *Device) Remove(n *Device) protocol.RosterEntry {
	m, ok := d.Head.Member(n.ID)
	if !ok {
		panic("not a member")
	}
	e, err := protocol.NewRosterRemove(rand.Reader, d.Key, d.Head, m, nil)
	if err != nil {
		panic(err)
	}
	head, err := protocol.ExtendRoster(d.Head, []protocol.RosterEntry{e})
	if err != nil {
		panic(err)
	}
	d.Chain, d.Head = append(append([]protocol.RosterEntry(nil), d.Chain...), e), head
	return e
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

// The same browser every time it is asked for by the same label: its key and its roster's first
// entry come from the label alone, so every process of a test stack, and every browser context
// it seeds, holds the one identity a machine approved.
func Fixture(label string) *Device {
	seed := sha256.Sum256([]byte("lem test browser key: " + label))
	key, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), seed[:])
	if err != nil {
		panic(err)
	}
	pub, err := key.PublicKey.Bytes()
	if err != nil {
		panic(err)
	}
	id, _ := protocol.DeviceIDOf(pub)
	d := &Device{Key: key, Pub: pub, ID: id, PinnedRoster: &protocol.PinnedRoster{}}
	// A nil random source: the signature is the same on every run.
	e, err := protocol.NewRosterGenesis(nil, key, sha256.Sum256([]byte("lem test roster root: "+label)))
	if err != nil {
		panic(err)
	}
	head, err := protocol.VerifyGenesis(e)
	if err != nil {
		panic(err)
	}
	d.Genesis, d.Chain, d.Head = e, []protocol.RosterEntry{e}, head
	if err := d.Pin(d.Chain); err != nil {
		panic(err)
	}
	return d
}

// What a test seeds a browser context with to make it this browser: the key as a JWK, to be
// imported as a key that cannot be exported again, and the roster as the browser stores it.
type Seed struct {
	JWK struct {
		Kty string `json:"kty"`
		Crv string `json:"crv"`
		D   string `json:"d"`
		X   string `json:"x"`
		Y   string `json:"y"`
	} `json:"jwk"`
	DK          string   `json:"dk"`
	Fingerprint string   `json:"fingerprint"`
	Root        string   `json:"root"`
	Seq         uint32   `json:"seq"`
	Head        string   `json:"head"`
	Entries     []string `json:"entries"`
}

func (d *Device) Seed() Seed {
	var s Seed
	raw, err := d.Key.Bytes()
	if err != nil {
		panic(err)
	}
	s.JWK.Kty, s.JWK.Crv = "EC", "P-256"
	s.JWK.D = protocol.EncodeBase64URL(raw)
	s.JWK.X, s.JWK.Y = protocol.EncodeBase64URL(d.Pub[1:33]), protocol.EncodeBase64URL(d.Pub[33:65])
	s.DK, s.Fingerprint = protocol.EncodeBase64URL(d.ID[:]), d.ID.Fingerprint()
	s.Root, s.Seq, s.Head = protocol.EncodeBase64URL(d.Head.Root[:]), d.Head.Seq, protocol.EncodeBase64URL(d.Head.Hash[:])
	for _, e := range d.Chain {
		b, err := json.Marshal(e)
		if err != nil {
			panic(err)
		}
		s.Entries = append(s.Entries, string(b))
	}
	return s
}

// What the dashboard signs when it opens a resource's own tab: the tab's key, for the resource
// and machine of m. The tab's origin and secret are made here.
func (d *Device) Delegate(tab *Device, m protocol.DelegationMessage) *protocol.Delegation {
	dg := &protocol.Delegation{NotAfterMs: m.NotAfterMs, TabKey: [protocol.P256PublicKeyLen]byte(tab.Pub), TabOrigin: m.TabOrigin}
	_, _ = rand.Read(dg.O[:])
	var err error
	if m.Binding, err = protocol.TabBinding(dg.O, tab.Pub); err != nil {
		panic(err)
	}
	msg, err := m.Encode()
	if err != nil {
		panic(err)
	}
	sig, err := protocol.SignP256(rand.Reader, d.Key, msg)
	if err != nil {
		panic(err)
	}
	dg.Signature = [protocol.P256SignatureLen]byte(sig)
	return dg
}
