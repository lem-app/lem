// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"sync"
)

// The roster is an account's own list of its browsers: a chain of entries, each signed by a
// browser already on it, the first by itself. A machine pins the head it was shown at the
// ceremony in its terminal and from then on takes only entries that extend that head, so no
// server can add a browser, take the machine back to a shorter roster, or show it another one.

const DomainRoster = "lem-roster-v1"

const (
	RosterAdd        = "add"
	RosterRemove     = "remove"
	RosterCheckpoint = "checkpoint"
)

const MaxRosterMembers = 32

// What a box may hold: a key sealed to one member. A machine never opens one; it bounds them.
const MaxRosterBoxBytes = 256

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
	Epoch   uint32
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
	if !validRosterDevice(d) || d.ID() != e.By {
		return RosterHead{}, ErrRoster
	}
	m, err := e.Message()
	if err != nil || !VerifyP256(d.Sig[:], m, e.Sig[:]) {
		return RosterHead{}, ErrRoster
	}
	h, _ := e.Hash()
	return RosterHead{Root: e.Root, Seq: 0, Hash: h, Epoch: e.Epoch, Members: []RosterDevice{d}}, nil
}

// A box key is a P-256 key, or all zero for a browser that has none yet.
func validRosterDevice(d RosterDevice) bool {
	if _, err := parseP256(d.Sig[:]); err != nil {
		return false
	}
	if d.Box == ([P256PublicKeyLen]byte{}) {
		return true
	}
	_, err := parseP256(d.Box[:])
	return err == nil
}

// The entries that follow head, in order. Each must be the very next one: the same roster, the
// next sequence, the hash of the entry before it, and signed by a browser that was on the roster
// before it. So a holder of head cannot be given another roster, an older one, or one where
// anybody but a member added a browser. Only adding is understood; anything else is refused, not
// skipped, so a chain can never be read as other than it is.
func ExtendRoster(head RosterHead, entries []RosterEntry) (RosterHead, error) {
	members := append([]RosterDevice(nil), head.Members...)
	for _, e := range entries {
		if e.Root != head.Root || e.Seq != head.Seq+1 || head.Seq == 0xffffffff || e.Prev != head.Hash {
			return RosterHead{}, ErrRoster
		}
		if e.Op != RosterAdd || len(e.Devices) != 1 || e.Epoch != head.Epoch || len(e.Boxes) > 1 {
			return RosterHead{}, ErrRoster
		}
		d := e.Devices[0]
		if !validRosterDevice(d) || len(members) >= MaxRosterMembers {
			return RosterHead{}, ErrRoster
		}
		var by *RosterDevice
		for i := range members {
			if members[i].ID() == d.ID() {
				return RosterHead{}, ErrRoster
			}
			if members[i].ID() == e.By {
				by = &members[i]
			}
		}
		// A box is for the browser being added and nobody else.
		for _, x := range e.Boxes {
			if x.To != d.ID() || len(x.Sealed) == 0 || len(x.Sealed) > MaxRosterBoxBytes {
				return RosterHead{}, ErrRoster
			}
		}
		m, err := e.Message()
		if by == nil || err != nil || !VerifyP256(by.Sig[:], m, e.Sig[:]) {
			return RosterHead{}, ErrRoster
		}
		h, _ := e.Hash()
		members = append(members, d)
		head = RosterHead{Root: e.Root, Seq: e.Seq, Hash: h, Epoch: e.Epoch, Members: append([]RosterDevice(nil), members...)}
	}
	return head, nil
}

// What a browser on the roster does to add another; here for the tests and the vectors.
func NewRosterAdd(random io.Reader, by *ecdsa.PrivateKey, head RosterHead, d RosterDevice) (RosterEntry, error) {
	pub, err := by.PublicKey.Bytes()
	if err != nil {
		return RosterEntry{}, err
	}
	e := RosterEntry{Root: head.Root, Seq: head.Seq + 1, Prev: head.Hash, Op: RosterAdd,
		Devices: []RosterDevice{d}, Epoch: head.Epoch, By: sha256.Sum256(pub)}
	m, err := e.Message()
	if err != nil {
		return RosterEntry{}, err
	}
	sig, err := SignP256(random, by, m)
	if err != nil {
		return RosterEntry{}, err
	}
	e.Sig = [P256SignatureLen]byte(sig)
	return e, nil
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

// A whole chain, from its first entry.
func VerifyRoster(entries []RosterEntry) (RosterHead, error) {
	if len(entries) == 0 || len(entries) > MaxRosterMembers {
		return RosterHead{}, ErrRoster
	}
	head, err := VerifyGenesis(entries[0])
	if err != nil {
		return RosterHead{}, err
	}
	return ExtendRoster(head, entries[1:])
}

// The hash of each entry of a chain, by sequence: what a holder compares a named head against.
func RosterHashes(entries []RosterEntry) ([][32]byte, error) {
	out := make([][32]byte, len(entries))
	for i, e := range entries {
		h, err := e.Hash()
		if err != nil {
			return nil, err
		}
		out[i] = h
	}
	return out, nil
}

func ParseRoster(raws []json.RawMessage) ([]RosterEntry, error) {
	if len(raws) == 0 || len(raws) > MaxRosterMembers {
		return nil, ErrRoster
	}
	out := make([]RosterEntry, len(raws))
	for i, raw := range raws {
		e, err := ParseRosterEntry(raw)
		if err != nil {
			return nil, ErrRoster
		}
		out[i] = e
	}
	return out, nil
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
	// Only adding is understood.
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
	if raw, ok := cs.raw("boxes"); ok {
		var boxes []json.RawMessage
		if json.Unmarshal(raw, &boxes) != nil || boxes == nil || len(boxes) > MaxRosterMembers {
			cs.fail("boxes", "must be an array of at most 32")
		}
		for _, rb := range boxes {
			bm, err := strictObject(rb)
			if err != nil {
				cs.fail("boxes", "not an object")
				break
			}
			bc := newClaimSet(bm)
			to, terr := decodeBase64URLN(bc.str("to"), 32)
			sealed, serr := DecodeBase64URL(bc.str("sealed"))
			if bc.done() != nil || terr != nil || serr != nil || len(sealed) == 0 || len(sealed) > MaxRosterBoxBytes {
				cs.fail("boxes", "a box is to and sealed")
				break
			}
			e.Boxes = append(e.Boxes, RosterBox{To: DeviceID(to), Sealed: sealed})
		}
	}
	if err := cs.done(); err != nil {
		return RosterEntry{}, err
	}
	if err := dev.done(); err != nil {
		return RosterEntry{}, err
	}
	return e, nil
}

// A roster as its holder keeps it: the whole chain, so that it can say what its head was at any
// earlier sequence and hand the chain to a browser that is behind. It only ever grows by entries
// that extend it; Pin and Unpin are the terminal's.
type PinnedRoster struct {
	// Called before a longer roster is taken, with the whole chain: an error refuses it.
	Keep func(entries []RosterEntry) error
	// Called when a member's signature names a head this roster never had.
	Fork func(seq uint32, theirs [32]byte, by DeviceID)

	mu      sync.Mutex
	pinned  bool
	head    RosterHead
	entries []RosterEntry
	hashes  [][32]byte
}

// Pin replaces what is held with a verified chain; this is what lem approve does.
func (p *PinnedRoster) Pin(entries []RosterEntry) error {
	head, err := VerifyRoster(entries)
	if err != nil {
		return err
	}
	hashes, err := RosterHashes(entries)
	if err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pinned, p.head, p.hashes = true, head, hashes
	p.entries = append([]RosterEntry(nil), entries...)
	return nil
}

func (p *PinnedRoster) Unpin() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pinned, p.head, p.entries, p.hashes = false, RosterHead{}, nil, nil
}

func (p *PinnedRoster) RosterHead() (RosterHead, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.head, p.pinned
}

// The chain and its head, read together: an offer signs the head of the very chain it carries.
// ChainEndsAt says whether an offer's roster ends at the head its hp covers: its last entry has
// that sequence and hash. Each entry's hash covers the ones before it through prev, which the
// chain's own verification checks; this is read before that, so a chain put in place of the signed
// one is refused as a changed message, never judged as a roster.
func ChainEndsAt(entries []RosterEntry, seq uint32, head [32]byte) bool {
	if len(entries) == 0 {
		return false
	}
	last := entries[len(entries)-1]
	h, err := last.Hash()
	return err == nil && last.Seq == seq && subtle.ConstantTimeCompare(h[:], head[:]) == 1
}

func (p *PinnedRoster) Snapshot() ([]RosterEntry, RosterHead, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]RosterEntry(nil), p.entries...), p.head, p.pinned
}

func (p *PinnedRoster) Entries() []RosterEntry {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]RosterEntry(nil), p.entries...)
}

// Whether entries are the held roster or its beginning.
func (p *PinnedRoster) Holds(entries []RosterEntry) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.pinned || len(entries) == 0 || len(entries) > len(p.hashes) {
		return false
	}
	for i, e := range entries {
		if h, err := e.Hash(); err != nil || h != p.hashes[i] {
			return false
		}
	}
	return true
}

func (p *PinnedRoster) RosterHashAt(seq uint32) ([32]byte, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.pinned || uint64(seq) >= uint64(len(p.hashes)) {
		return [32]byte{}, false
	}
	return p.hashes[seq], true
}

// Verified again here, against what is held now: the caller's check and this are then one step
// even if the terminal replaced the roster in between.
func (p *PinnedRoster) AdvanceRoster(to RosterHead, entries []RosterEntry) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.pinned {
		return false
	}
	next, err := ExtendRoster(p.head, entries)
	if err != nil || next.Seq != to.Seq || next.Hash != to.Hash {
		return false
	}
	hashes, err := RosterHashes(entries)
	if err != nil {
		return false
	}
	all := append(append([]RosterEntry(nil), p.entries...), entries...)
	if p.Keep != nil && p.Keep(all) != nil {
		return false
	}
	p.head, p.entries, p.hashes = next, all, append(p.hashes, hashes...)
	return true
}

func (p *PinnedRoster) RosterFork(seq uint32, theirs [32]byte, by DeviceID) {
	if p.Fork != nil {
		p.Fork(seq, theirs, by)
	}
}
