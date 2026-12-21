// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A browser's device key and its roster, for tests that play the browser.
package devicetest

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"

	"github.com/lem-app/lem/internal/protocol"
)

type Device struct {
	Key *ecdsa.PrivateKey
	Pub []byte
	// The box key the account key is sealed to, and the account key this browser holds now.
	Box     *ecdh.PrivateKey
	A       [32]byte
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
	if _, err := rand.Read(d.A[:]); err != nil {
		panic(err)
	}
	e, err := protocol.NewRosterGenesis(rand.Reader, d.Key, d.BoxPub(), d.A, root)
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
	box, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	id, _ := protocol.DeviceIDOf(pub)
	return &Device{Key: key, Pub: pub, Box: box, ID: id, PinnedRoster: &protocol.PinnedRoster{}}
}

func (d *Device) BoxPub() [protocol.P256PublicKeyLen]byte {
	return [protocol.P256PublicKeyLen]byte(d.Box.PublicKey().Bytes())
}

// As the roster lists it.
func (d *Device) Member() protocol.RosterDevice {
	return protocol.RosterDevice{Sig: [protocol.P256PublicKeyLen]byte(d.Pub), Box: d.BoxPub()}
}

// d adds n to its roster; both then hold the longer chain. What machines hold is unchanged.
// The checkpoint due at the next sequence, first, as a browser writes it.
func (d *Device) checkpointDue() {
	if (d.Head.Seq+1)%protocol.RosterCheckpointEvery != 0 {
		return
	}
	e, err := protocol.NewRosterCheckpoint(rand.Reader, d.Key, d.Head, d.A)
	if err != nil {
		panic(err)
	}
	head, err := protocol.ExtendRoster(d.Head, []protocol.RosterEntry{e})
	if err != nil {
		panic(err)
	}
	d.Chain, d.Head = append(append([]protocol.RosterEntry(nil), d.Chain...), e), head
}

func (d *Device) Add(n *Device) protocol.RosterEntry {
	d.checkpointDue()
	e, err := protocol.NewRosterAdd(rand.Reader, d.Key, d.Head, n.Member(), d.A)
	if err != nil {
		panic(err)
	}
	head, err := protocol.ExtendRoster(d.Head, []protocol.RosterEntry{e})
	if err != nil {
		panic(err)
	}
	d.Chain, d.Head = append(append([]protocol.RosterEntry(nil), d.Chain...), e), head
	n.Genesis, n.Chain, n.Head, n.A = d.Genesis, d.Chain, head, d.A
	return e
}

// d removes n from its roster with a new account key; d then holds the longer chain and the new
// key, n neither. What machines hold is unchanged.
func (d *Device) Remove(n *Device) protocol.RosterEntry {
	d.checkpointDue()
	m, ok := d.Head.Member(n.ID)
	if !ok {
		panic("not a member")
	}
	var next [32]byte
	if _, err := rand.Read(next[:]); err != nil {
		panic(err)
	}
	e, err := protocol.NewRosterRemove(rand.Reader, d.Key, d.Head, m, next)
	if err != nil {
		panic(err)
	}
	head, err := protocol.ExtendRoster(d.Head, []protocol.RosterEntry{e})
	if err != nil {
		panic(err)
	}
	d.Chain, d.Head, d.A = append(append([]protocol.RosterEntry(nil), d.Chain...), e), head, next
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
	boxSeed := sha256.Sum256([]byte("lem test browser box key: " + label))
	box, err := ecdh.P256().NewPrivateKey(boxSeed[:])
	if err != nil {
		panic(err)
	}
	id, _ := protocol.DeviceIDOf(pub)
	d := &Device{Key: key, Pub: pub, Box: box, ID: id, PinnedRoster: &protocol.PinnedRoster{},
		A: sha256.Sum256([]byte("lem test account key: " + label))}
	// A source of bytes from the label alone: the entry, its box included, is the same on every run.
	e, err := protocol.NewRosterGenesis(&labelReader{label: label}, key, d.BoxPub(), d.A, sha256.Sum256([]byte("lem test roster root: "+label)))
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

// SHA-256 of the label and a counter, block after block.
type labelReader struct {
	label string
	n     uint64
	buf   []byte
}

func (r *labelReader) Read(p []byte) (int, error) {
	for len(r.buf) < len(p) {
		h := sha256.Sum256(binary.BigEndian.AppendUint64([]byte("lem test bytes: "+r.label), r.n))
		r.n++
		r.buf = append(r.buf, h[:]...)
	}
	n := copy(p, r.buf)
	r.buf = r.buf[n:]
	return n, nil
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
	// The box key, as an ECDH JWK of the same shape.
	BoxJWK struct {
		Kty string `json:"kty"`
		Crv string `json:"crv"`
		D   string `json:"d"`
		X   string `json:"x"`
		Y   string `json:"y"`
	} `json:"box_jwk"`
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
	bp := d.BoxPub()
	s.BoxJWK.Kty, s.BoxJWK.Crv = "EC", "P-256"
	s.BoxJWK.D = protocol.EncodeBase64URL(d.Box.Bytes())
	s.BoxJWK.X, s.BoxJWK.Y = protocol.EncodeBase64URL(bp[1:33]), protocol.EncodeBase64URL(bp[33:65])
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
