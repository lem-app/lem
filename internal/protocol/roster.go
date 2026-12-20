// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
)

// The roster is an account's own list of its browsers: a chain of entries, each signed by a
// browser already on it, the first by itself. A machine pins the head it was shown at the
// ceremony in its terminal and admits only browsers on it, so no server can add one.

const DomainRoster = "lem-roster-v1"

const (
	RosterAdd        = "add"
	RosterRemove     = "remove"
	RosterCheckpoint = "checkpoint"
)

const MaxRosterMembers = 32

// Box is the browser's encryption key; a browser that has none yet carries 65 zero bytes.
type RosterDevice struct {
	Sig [P256PublicKeyLen]byte
	Box [P256PublicKeyLen]byte
}

func (d RosterDevice) ID() DeviceID { return sha256.Sum256(d.Sig[:]) }

type RosterBox struct {
	To     DeviceID
	Sealed []byte
}

type RosterEntry struct {
	Root    [32]byte
	Seq     uint32
	Prev    [32]byte
	Op      string
	Devices []RosterDevice // one for add and remove, the whole set for a checkpoint
	Epoch   uint32
	Boxes   []RosterBox
	By      DeviceID
	Sig     [P256SignatureLen]byte
}

// The signed bytes. Counts are bounded so they fit their prefixes.
func (e RosterEntry) Message() ([]byte, error) {
	if e.Op != RosterAdd && e.Op != RosterRemove && e.Op != RosterCheckpoint {
		return nil, fieldErr("op", "must be add, remove or checkpoint")
	}
	if len(e.Devices) == 0 || len(e.Devices) > MaxRosterMembers || len(e.Boxes) > MaxRosterMembers {
		return nil, fieldErr("roster", "devices or boxes out of range")
	}
	b := appendDomain(make([]byte, 0, 512), DomainRoster)
	b = append(b, e.Root[:]...)
	b = appendU32(b, e.Seq)
	b = append(b, e.Prev[:]...)
	var err error
	if b, err = appendStr16(b, "op", e.Op); err != nil {
		return nil, err
	}
	b = binary.BigEndian.AppendUint16(b, uint16(len(e.Devices)))
	for _, d := range e.Devices {
		b = append(append(b, d.Sig[:]...), d.Box[:]...)
	}
	b = appendU32(b, e.Epoch)
	b = binary.BigEndian.AppendUint16(b, uint16(len(e.Boxes)))
	for _, x := range e.Boxes {
		h := sha256.Sum256(x.Sealed)
		b = append(append(b, x.To[:]...), h[:]...)
	}
	return append(b, e.By[:]...), nil
}

func (e RosterEntry) Hash() ([32]byte, error) {
	m, err := e.Message()
	if err != nil {
		return [32]byte{}, err
	}
	return sha256.Sum256(append(m, e.Sig[:]...)), nil
}

// The head a verifier holds: where the chain stands and who is on it.
type RosterHead struct {
	Root    [32]byte
	Seq     uint32
	Hash    [32]byte
	Members []RosterDevice
}

func (h RosterHead) Member(id DeviceID) (RosterDevice, bool) {
	for _, m := range h.Members {
		if m.ID() == id {
			return m, true
		}
	}
	return RosterDevice{}, false
}

var ErrRoster = errors.New("protocol: roster refused")

// The first entry: sequence 0, no predecessor, one browser adding itself, signed by that browser.
func VerifyGenesis(e RosterEntry) (RosterHead, error) {
	var zero [32]byte
	if e.Seq != 0 || e.Prev != zero || e.Op != RosterAdd || len(e.Devices) != 1 || len(e.Boxes) != 0 || e.Root == zero {
		return RosterHead{}, ErrRoster
	}
	d := e.Devices[0]
	if _, err := parseP256(d.Sig[:]); err != nil || d.ID() != e.By {
		return RosterHead{}, ErrRoster
	}
	m, err := e.Message()
	if err != nil || !VerifyP256(d.Sig[:], m, e.Sig[:]) {
		return RosterHead{}, ErrRoster
	}
	h, _ := e.Hash()
	return RosterHead{Root: e.Root, Seq: 0, Hash: h, Members: []RosterDevice{d}}, nil
}

// What a browser does the first time it is used; here for the tests and the vectors.
func NewRosterGenesis(random io.Reader, priv *ecdsa.PrivateKey, root [32]byte) (RosterEntry, error) {
	pub, err := priv.PublicKey.Bytes()
	if err != nil {
		return RosterEntry{}, err
	}
	d := RosterDevice{Sig: [P256PublicKeyLen]byte(pub)}
	e := RosterEntry{Root: root, Op: RosterAdd, Devices: []RosterDevice{d}, By: d.ID()}
	m, err := e.Message()
	if err != nil {
		return RosterEntry{}, err
	}
	sig, err := SignP256(random, priv, m)
	if err != nil {
		return RosterEntry{}, err
	}
	e.Sig = [P256SignatureLen]byte(sig)
	return e, nil
}

// A chain as a ceremony delivers it. Only a roster of one browser is understood: an entry after
// the first is refused, not skipped, so a longer chain can never be read as a shorter one.
func VerifyRoster(entries []RosterEntry) (RosterHead, error) {
	if len(entries) != 1 {
		return RosterHead{}, ErrRoster
	}
	return VerifyGenesis(entries[0])
}

func (e RosterEntry) MarshalJSON() ([]byte, error) {
	type dev struct {
		Sig string `json:"sig"`
		Box string `json:"box"`
	}
	type box struct {
		To     string `json:"to"`
		Sealed string `json:"sealed"`
	}
	v := struct {
		Root    string `json:"root"`
		Seq     uint32 `json:"seq"`
		Prev    string `json:"prev"`
		Op      string `json:"op"`
		Device  *dev   `json:"device,omitempty"`
		Members []dev  `json:"members,omitempty"`
		Epoch   uint32 `json:"epoch"`
		Boxes   []box  `json:"boxes"`
		By      string `json:"by"`
		Sig     string `json:"sig"`
	}{
		Root: EncodeBase64URL(e.Root[:]), Seq: e.Seq, Prev: EncodeBase64URL(e.Prev[:]), Op: e.Op,
		Epoch: e.Epoch, Boxes: []box{}, By: EncodeBase64URL(e.By[:]), Sig: EncodeBase64URL(e.Sig[:]),
	}
	ds := make([]dev, len(e.Devices))
	for i, d := range e.Devices {
		ds[i] = dev{Sig: EncodeBase64URL(d.Sig[:]), Box: EncodeBase64URL(d.Box[:])}
	}
	switch {
	case e.Op == RosterCheckpoint:
		v.Members = ds
	case len(ds) == 1:
		v.Device = &ds[0]
	default:
		return nil, fieldErr("device", "exactly one for add and remove")
	}
	for _, x := range e.Boxes {
		v.Boxes = append(v.Boxes, box{To: EncodeBase64URL(x.To[:]), Sealed: EncodeBase64URL(x.Sealed)})
	}
	return json.Marshal(v)
}

func ParseRosterEntry(raw []byte) (RosterEntry, error) {
	m, err := strictObject(raw)
	if err != nil {
		return RosterEntry{}, err
	}
	cs := newClaimSet(m)
	var e RosterEntry
	fixed := func(name string, dst []byte) {
		b, err := decodeBase64URLN(cs.str(name), len(dst))
		if err != nil {
			cs.fail(name, "not the right length in base64url")
			return
		}
		copy(dst, b)
	}
	fixed("root", e.Root[:])
	e.Seq = uint32(cs.uint("seq", 0, 0xffffffff))
	fixed("prev", e.Prev[:])
	e.Op = cs.str("op")
	e.Epoch = uint32(cs.uint("epoch", 0, 0xffffffff))
	fixed("by", e.By[:])
	fixed("sig", e.Sig[:])
	// Only what a roster of one browser holds: one device, no boxes.
	if e.Op != RosterAdd {
		cs.fail("op", "only add is understood")
	}
	dev := cs.object("device")
	var d RosterDevice
	for name, dst := range map[string][]byte{"sig": d.Sig[:], "box": d.Box[:]} {
		b, err := decodeBase64URLN(dev.str(name), len(dst))
		if err != nil {
			dev.fail(name, "not 65 bytes in base64url")
			continue
		}
		copy(dst, b)
	}
	e.Devices = []RosterDevice{d}
	if boxes, ok := cs.raw("boxes"); ok && !bytes.Equal(bytes.TrimSpace(boxes), []byte("[]")) {
		cs.fail("boxes", "must be empty")
	}
	if err := cs.done(); err != nil {
		return RosterEntry{}, err
	}
	if err := dev.done(); err != nil {
		return RosterEntry{}, err
	}
	return e, nil
}
