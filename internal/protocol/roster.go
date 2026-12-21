// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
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
	// A member pinned a machine: what every other member's browser announces and pins too.
	RosterMachine = "machine"
)

const MaxRosterMembers = 32

// Every entry at a multiple of this sequence is a checkpoint, and no other is: a chain read from
// one needs nothing before it, so what a holder keeps and carries stays bounded.
const RosterCheckpointEvery = 32

// The most entries a holder keeps or a message carries: from the last checkpoint at least
// RosterCheckpointEvery behind the head, so a holder up to that far behind still finds its own
// head in what it is sent.
const MaxRosterChain = 2 * RosterCheckpointEvery

// What a box may hold: the account key sealed to one member. A machine never opens one; it
// bounds them.
const MaxRosterBoxBytes = 256

// A note is sealed to the members under the account key; a machine bounds it and reads nothing.
const MaxRosterNoteBytes = 512

// Box is the browser's encryption key, the one the account key is boxed to: every member has one.
type RosterDevice struct {
	Sig [P256PublicKeyLen]byte
	Box [P256PublicKeyLen]byte
}

func (d RosterDevice) ID() DeviceID { return sha256.Sum256(d.Sig[:]) }

type RosterBox struct {
	To     DeviceID
	Sealed []byte
}

// A machine as the member who linked it pinned it.
type RosterMachinePin struct {
	ID         string
	Key        [32]byte
	KeyVersion uint32
}

type RosterEntry struct {
	Root    [32]byte
	Seq     uint32
	Prev    [32]byte
	Op      string
	Devices []RosterDevice // one for add and remove, the whole set for a checkpoint, none for machine
	Machine *RosterMachinePin
	Epoch   uint32
	Boxes   []RosterBox
	By      DeviceID
	// Sealed to the members: who or what the entry names, and when. Nil when the writer had no
	// account key.
	Note []byte
	Sig  [P256SignatureLen]byte
}

// The signed bytes. Counts are bounded so they fit their prefixes. A machine's pin and the hash
// of a note follow by, the first when op says so and the second when there is a note: each has a
// fixed length, so no two entries sign the same bytes.
func (e RosterEntry) Message() ([]byte, error) {
	var nd int
	switch e.Op {
	case RosterAdd, RosterRemove:
		nd = 1
	case RosterCheckpoint:
		nd = len(e.Devices)
		if nd == 0 {
			nd = -1
		}
	case RosterMachine:
		if e.Machine == nil {
			return nil, fieldErr("machine", "missing")
		}
	default:
		return nil, fieldErr("op", "must be add, remove, checkpoint or machine")
	}
	if len(e.Devices) != nd || len(e.Devices) > MaxRosterMembers || len(e.Boxes) > MaxRosterMembers {
		return nil, fieldErr("roster", "devices or boxes out of range")
	}
	if (e.Op == RosterMachine) != (e.Machine != nil) || len(e.Note) > MaxRosterNoteBytes || (e.Note != nil && len(e.Note) == 0) {
		return nil, fieldErr("roster", "machine or note out of range")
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
	b = append(b, e.By[:]...)
	if m := e.Machine; m != nil {
		if b, err = appendStr16(b, "machine id", m.ID); err != nil {
			return nil, err
		}
		b = appendU32(append(b, m.Key[:]...), m.KeyVersion)
	}
	if e.Note != nil {
		h := sha256.Sum256(e.Note)
		b = append(b, h[:]...)
	}
	return b, nil
}

// An entry's hash is of what was signed, not of the signature: M names its signer (by, the hash
// of its key), so the chain commits to the bytes and who signed them, and a second valid signature
// over the same M, which anyone could make were one malleable, is the same entry and no fork.
func (e RosterEntry) Hash() ([32]byte, error) {
	m, err := e.Message()
	if err != nil {
		return [32]byte{}, err
	}
	return sha256.Sum256(m), nil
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

// Both keys are P-256 points: a browser with no box key could be given no account key.
func validRosterDevice(d RosterDevice) bool {
	if _, err := parseP256(d.Sig[:]); err != nil {
		return false
	}
	_, err := parseP256(d.Box[:])
	return err == nil
}

// Exactly one box for each of to, and none for anybody else: a member left
// without the account key, or a box for a stranger, is refused rather than read past.
func boxesFor(to []RosterDevice, boxes []RosterBox) bool {
	want := map[DeviceID]bool{}
	for _, d := range to {
		want[d.ID()] = true
	}
	if len(boxes) != len(want) {
		return false
	}
	for _, x := range boxes {
		if !want[x.To] || len(x.Sealed) == 0 || len(x.Sealed) > MaxRosterBoxBytes {
			return false
		}
		delete(want, x.To)
	}
	return true
}

func signedBy(by RosterDevice, e RosterEntry) bool {
	m, err := e.Message()
	return err == nil && VerifyP256(by.Sig[:], m, e.Sig[:])
}

func headAfter(e RosterEntry, epoch uint32, members []RosterDevice) RosterHead {
	h, _ := e.Hash()
	return RosterHead{Root: e.Root, Seq: e.Seq, Hash: h, Epoch: epoch, Members: append([]RosterDevice(nil), members...)}
}

// Where a chain may start: the first entry, sequence 0, one browser adding itself and signing it
// (with a box of the account key to itself); or a checkpoint, which lists
// every member and is signed by one of them. A checkpoint vouches for nothing before it: a holder
// takes a chain that starts at one only where it already trusts that entry, as its own stored
// chain, or the chain a link sealed under the secret the person carried.
func verifyBase(e RosterEntry) (RosterHead, error) {
	if e.Root == ([32]byte{}) {
		return RosterHead{}, ErrRoster
	}
	switch {
	case e.Seq == 0:
		if e.Prev != ([32]byte{}) || e.Op != RosterAdd || e.Epoch != 0 || len(e.Devices) != 1 {
			return RosterHead{}, ErrRoster
		}
		d := e.Devices[0]
		if !validRosterDevice(d) || d.ID() != e.By || !boxesFor(e.Devices, e.Boxes) || !signedBy(d, e) {
			return RosterHead{}, ErrRoster
		}
		return headAfter(e, 0, e.Devices), nil
	case e.Seq%RosterCheckpointEvery == 0 && e.Op == RosterCheckpoint:
		by, ok := validMembers(e.Devices, e.By)
		if !ok || !boxesFor(e.Devices, e.Boxes) || !signedBy(by, e) {
			return RosterHead{}, ErrRoster
		}
		return headAfter(e, e.Epoch, e.Devices), nil
	}
	return RosterHead{}, ErrRoster
}

// The first entry of a roster, alone.
func VerifyGenesis(e RosterEntry) (RosterHead, error) {
	if e.Seq != 0 {
		return RosterHead{}, ErrRoster
	}
	return verifyBase(e)
}

// A member set: 1 to 32 valid keys, none twice; and which of them is by.
func validMembers(ms []RosterDevice, by DeviceID) (RosterDevice, bool) {
	if len(ms) == 0 || len(ms) > MaxRosterMembers {
		return RosterDevice{}, false
	}
	var signer *RosterDevice
	seen := map[DeviceID]bool{}
	for i, m := range ms {
		if !validRosterDevice(m) || seen[m.ID()] {
			return RosterDevice{}, false
		}
		seen[m.ID()] = true
		if m.ID() == by {
			signer = &ms[i]
		}
	}
	if signer == nil {
		return RosterDevice{}, false
	}
	return *signer, true
}

func validMachinePin(m *RosterMachinePin) bool {
	return m != nil && validStr16(m.ID) && len(m.ID) <= 64 && m.KeyVersion >= 1 && m.Key != ([32]byte{})
}

// The entry that follows head, by the rules every holder applies alike: the same roster, the next
// sequence, the hash of the entry before, signed by a browser on the roster before it, and a
// checkpoint exactly at every 32nd sequence.
//
//   - add: a browser not on it yet, at most 32 in all; the epoch unchanged; a box only for the
//     added browser.
//   - remove: a member, the signer itself allowed, never the last; the epoch one higher; a box of
//     the new account key for every remaining member.
//   - checkpoint: the whole member set as it is; the epoch unchanged; a box for every member.
//   - machine: a machine's pin; members and epoch unchanged; no box.
//
// Anything else is refused, not skipped, so a chain is never read as other than it is.
func nextRoster(head RosterHead, e RosterEntry) (RosterHead, error) {
	if e.Root != head.Root || head.Seq == 0xffffffff || e.Seq != head.Seq+1 || e.Prev != head.Hash {
		return RosterHead{}, ErrRoster
	}
	if (e.Seq%RosterCheckpointEvery == 0) != (e.Op == RosterCheckpoint) || len(e.Note) > MaxRosterNoteBytes {
		return RosterHead{}, ErrRoster
	}
	by, ok := head.Member(e.By)
	if !ok || !signedBy(by, e) {
		return RosterHead{}, ErrRoster
	}
	members, epoch := head.Members, head.Epoch
	switch e.Op {
	case RosterAdd:
		if len(e.Devices) != 1 || e.Epoch != epoch || len(members) >= MaxRosterMembers {
			return RosterHead{}, ErrRoster
		}
		d := e.Devices[0]
		if _, on := head.Member(d.ID()); on || !validRosterDevice(d) || !boxesFor(e.Devices, e.Boxes) {
			return RosterHead{}, ErrRoster
		}
		members = append(append([]RosterDevice(nil), members...), d)
	case RosterRemove:
		if len(e.Devices) != 1 || epoch == 0xffffffff || e.Epoch != epoch+1 {
			return RosterHead{}, ErrRoster
		}
		d := e.Devices[0]
		if m, on := head.Member(d.ID()); !on || m != d {
			return RosterHead{}, ErrRoster
		}
		rest := make([]RosterDevice, 0, len(members))
		for _, m := range members {
			if m.ID() != d.ID() {
				rest = append(rest, m)
			}
		}
		if len(rest) == 0 || !boxesFor(rest, e.Boxes) {
			return RosterHead{}, ErrRoster
		}
		members, epoch = rest, e.Epoch
	case RosterCheckpoint:
		if e.Epoch != epoch || len(e.Devices) != len(members) || !boxesFor(members, e.Boxes) {
			return RosterHead{}, ErrRoster
		}
		for i := range members {
			if e.Devices[i] != members[i] {
				return RosterHead{}, ErrRoster
			}
		}
	case RosterMachine:
		if e.Epoch != epoch || len(e.Devices) != 0 || len(e.Boxes) != 0 || !validMachinePin(e.Machine) {
			return RosterHead{}, ErrRoster
		}
	default:
		return RosterHead{}, ErrRoster
	}
	return headAfter(e, epoch, members), nil
}

// The entries that follow head, in order, each by nextRoster.
func ExtendRoster(head RosterHead, entries []RosterEntry) (RosterHead, error) {
	for _, e := range entries {
		next, err := nextRoster(head, e)
		if err != nil {
			return RosterHead{}, err
		}
		head = next
	}
	return head, nil
}

func signRoster(random io.Reader, by *ecdsa.PrivateKey, e RosterEntry) (RosterEntry, error) {
	pub, err := by.PublicKey.Bytes()
	if err != nil {
		return RosterEntry{}, err
	}
	e.By = sha256.Sum256(pub)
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

// What a browser on the roster does to add another, a being the account key it holds; here for
// the tests and the vectors.
func NewRosterAdd(random io.Reader, by *ecdsa.PrivateKey, head RosterHead, d RosterDevice, a [32]byte) (RosterEntry, error) {
	boxes, err := sealRosterBoxes(random, a, []RosterDevice{d}, head.Root, head.Epoch)
	if err != nil {
		return RosterEntry{}, err
	}
	return signRoster(random, by, RosterEntry{Root: head.Root, Seq: head.Seq + 1, Prev: head.Hash, Op: RosterAdd,
		Devices: []RosterDevice{d}, Epoch: head.Epoch, Boxes: boxes})
}

// A member removing d, next being the new account key boxed to each remaining member; here for
// the tests and the vectors.
func NewRosterRemove(random io.Reader, by *ecdsa.PrivateKey, head RosterHead, d RosterDevice, next [32]byte) (RosterEntry, error) {
	var rest []RosterDevice
	for _, m := range head.Members {
		if m != d {
			rest = append(rest, m)
		}
	}
	boxes, err := sealRosterBoxes(random, next, rest, head.Root, head.Epoch+1)
	if err != nil {
		return RosterEntry{}, err
	}
	return signRoster(random, by, RosterEntry{Root: head.Root, Seq: head.Seq + 1, Prev: head.Hash, Op: RosterRemove,
		Devices: []RosterDevice{d}, Epoch: head.Epoch + 1, Boxes: boxes})
}

func NewRosterCheckpoint(random io.Reader, by *ecdsa.PrivateKey, head RosterHead, a [32]byte) (RosterEntry, error) {
	boxes, err := sealRosterBoxes(random, a, head.Members, head.Root, head.Epoch)
	if err != nil {
		return RosterEntry{}, err
	}
	return signRoster(random, by, RosterEntry{Root: head.Root, Seq: head.Seq + 1, Prev: head.Hash, Op: RosterCheckpoint,
		Devices: append([]RosterDevice(nil), head.Members...), Epoch: head.Epoch, Boxes: boxes})
}

func NewRosterMachine(random io.Reader, by *ecdsa.PrivateKey, head RosterHead, m RosterMachinePin) (RosterEntry, error) {
	return signRoster(random, by, RosterEntry{Root: head.Root, Seq: head.Seq + 1, Prev: head.Hash, Op: RosterMachine,
		Machine: &m, Epoch: head.Epoch})
}

// What a browser does the first time it is used: its own keys, and the account's first key boxed
// to itself; here for the tests and the vectors.
func NewRosterGenesis(random io.Reader, priv *ecdsa.PrivateKey, box [P256PublicKeyLen]byte, a, root [32]byte) (RosterEntry, error) {
	pub, err := priv.PublicKey.Bytes()
	if err != nil {
		return RosterEntry{}, err
	}
	d := RosterDevice{Sig: [P256PublicKeyLen]byte(pub), Box: box}
	boxes, err := sealRosterBoxes(random, a, []RosterDevice{d}, root, 0)
	if err != nil {
		return RosterEntry{}, err
	}
	return signRoster(random, priv, RosterEntry{Root: root, Op: RosterAdd, Devices: []RosterDevice{d}, Boxes: boxes})
}

// A whole chain, from its first entry or from a checkpoint (see verifyBase for what the second
// asks of the caller).
func VerifyRoster(entries []RosterEntry) (RosterHead, error) {
	if len(entries) == 0 || len(entries) > MaxRosterChain {
		return RosterHead{}, ErrRoster
	}
	head, err := verifyBase(entries[0])
	if err != nil {
		return RosterHead{}, err
	}
	return ExtendRoster(head, entries[1:])
}

// Where a holder's chain may begin once it has grown: the last checkpoint at least
// RosterCheckpointEvery behind the head, or where it began. What came before is dropped.
func TrimRoster(entries []RosterEntry) []RosterEntry {
	if len(entries) == 0 {
		return entries
	}
	head := entries[len(entries)-1].Seq
	from := 0
	for i, e := range entries {
		if i > 0 && e.Op == RosterCheckpoint && head-e.Seq >= RosterCheckpointEvery {
			from = i
		}
	}
	return entries[from:]
}

// The hash of each entry of a chain, in order.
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

// The entries of chain that follow head: what a holder at head takes from a chain sent whole.
// ok is false when chain does not reach past head, or begins after it.
func RosterAfter(chain []RosterEntry, head uint32) ([]RosterEntry, bool) {
	if len(chain) == 0 || chain[len(chain)-1].Seq <= head || chain[0].Seq > head+1 {
		return nil, false
	}
	for i, e := range chain {
		if e.Seq == head+1 {
			return chain[i:], true
		}
	}
	return nil, false
}

func ParseRoster(raws []json.RawMessage) ([]RosterEntry, error) {
	if len(raws) == 0 || len(raws) > MaxRosterChain {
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
	if _, err := e.Message(); err != nil {
		return nil, err
	}
	var b bytes.Buffer
	str := func(k, v string) { fmt.Fprintf(&b, "%q:%q,", k, v) }
	dev := func(d RosterDevice) string {
		return fmt.Sprintf(`{"sig":%q,"box":%q}`, EncodeBase64URL(d.Sig[:]), EncodeBase64URL(d.Box[:]))
	}
	b.WriteByte('{')
	str("root", EncodeBase64URL(e.Root[:]))
	fmt.Fprintf(&b, `"seq":%d,`, e.Seq)
	str("prev", EncodeBase64URL(e.Prev[:]))
	str("op", e.Op)
	switch e.Op {
	case RosterCheckpoint:
		b.WriteString(`"members":[`)
		for i, d := range e.Devices {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(dev(d))
		}
		b.WriteString(`],`)
	case RosterMachine:
		fmt.Fprintf(&b, `"machine":{"id":%q,"key":%q,"mkv":%d},`, e.Machine.ID, EncodeBase64URL(e.Machine.Key[:]), e.Machine.KeyVersion)
	default:
		fmt.Fprintf(&b, `"device":%s,`, dev(e.Devices[0]))
	}
	fmt.Fprintf(&b, `"epoch":%d,"boxes":[`, e.Epoch)
	for i, x := range e.Boxes {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, `{"to":%q,"sealed":%q}`, EncodeBase64URL(x.To[:]), EncodeBase64URL(x.Sealed))
	}
	b.WriteString(`],`)
	str("by", EncodeBase64URL(e.By[:]))
	if e.Note != nil {
		str("note", EncodeBase64URL(e.Note))
	}
	fmt.Fprintf(&b, `"sig":%q}`, EncodeBase64URL(e.Sig[:]))
	return b.Bytes(), nil
}

func parseRosterDevice(cs *claimSet) RosterDevice {
	var d RosterDevice
	for _, f := range []struct {
		name string
		dst  []byte
	}{{"sig", d.Sig[:]}, {"box", d.Box[:]}} {
		b, err := decodeBase64URLN(cs.str(f.name), len(f.dst))
		if err != nil {
			cs.fail(f.name, "not 65 bytes in base64url")
			continue
		}
		copy(f.dst, b)
	}
	return d
}

// The longest entry text taken, as the dashboard takes it.
const MaxRosterEntryText = 16384

func ParseRosterEntry(raw []byte) (RosterEntry, error) {
	if len(raw) > MaxRosterEntryText {
		return RosterEntry{}, fieldErr("entry", "not an entry text")
	}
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
	var inner []*claimSet
	switch e.Op {
	case RosterAdd, RosterRemove:
		dev := cs.object("device")
		e.Devices = []RosterDevice{parseRosterDevice(dev)}
		inner = append(inner, dev)
	case RosterCheckpoint:
		raw, _ := cs.raw("members")
		var ms []json.RawMessage
		if json.Unmarshal(raw, &ms) != nil || len(ms) == 0 || len(ms) > MaxRosterMembers {
			cs.fail("members", "must be an array of 1 to 32")
		}
		for _, rm := range ms {
			mm, err := strictObject(rm)
			if err != nil {
				cs.fail("members", "not an object")
				break
			}
			mc := newClaimSet(mm)
			e.Devices = append(e.Devices, parseRosterDevice(mc))
			inner = append(inner, mc)
		}
	case RosterMachine:
		mc := cs.object("machine")
		pin := &RosterMachinePin{ID: mc.str("id"), KeyVersion: uint32(mc.uint("mkv", 1, 0xffffffff))}
		if k, err := decodeBase64URLN(mc.str("key"), 32); err != nil {
			mc.fail("key", "not 32 bytes in base64url")
		} else {
			copy(pin.Key[:], k)
		}
		if !validMachinePin(pin) {
			mc.fail("id", "not a machine id")
		}
		e.Machine = pin
		inner = append(inner, mc)
	default:
		cs.fail("op", "must be add, remove, checkpoint or machine")
	}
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
	if _, ok := m["note"]; ok {
		note, err := DecodeBase64URL(cs.str("note"))
		if err != nil || len(note) == 0 || len(note) > MaxRosterNoteBytes {
			cs.fail("note", "1 to 512 bytes in base64url")
		}
		e.Note = note
	}
	if err := cs.done(); err != nil {
		return RosterEntry{}, err
	}
	for _, c := range inner {
		if err := c.done(); err != nil {
			return RosterEntry{}, err
		}
	}
	if _, err := e.Message(); err != nil {
		return RosterEntry{}, err
	}
	return e, nil
}

// A roster as its holder keeps it: the chain from where TrimRoster lets it begin, so that it can
// say what its head was at each sequence since and hand the chain to a holder that is behind. It
// only ever grows by entries that extend it; Pin and Unpin are the terminal's.
type PinnedRoster struct {
	// Called before a longer roster is taken, with the chain as it will be kept and the sequence
	// from which each member has been on it: an error refuses it.
	Keep func(entries []RosterEntry, joined map[DeviceID]uint32) error
	// Called when a member's signature names a head this roster never had.
	Fork func(seq uint32, theirs [32]byte, by DeviceID)

	mu      sync.Mutex
	pinned  bool
	head    RosterHead
	entries []RosterEntry
	// hashes[i] is the hash of entries[i], whose sequence is entries[0]'s plus i.
	hashes [][32]byte
	// The sequence from which each member has been on the roster without a break, carried forward
	// as entries are added: trimming the chain keeps no add or remove that is older than its
	// window, and an honest member's long-lived connection and tabs must not end with it. Pinned
	// from a chain that begins at a checkpoint, the members it names are known from there only.
	joined map[DeviceID]uint32
}

// The joined map after entries, from what it was.
func joinedAfter(joined map[DeviceID]uint32, entries []RosterEntry) map[DeviceID]uint32 {
	out := make(map[DeviceID]uint32, len(joined)+1)
	for id, s := range joined {
		out[id] = s
	}
	for _, e := range entries {
		switch e.Op {
		case RosterAdd:
			out[e.Devices[0].ID()] = e.Seq
		case RosterRemove:
			delete(out, e.Devices[0].ID())
		case RosterCheckpoint:
			for _, d := range e.Devices {
				if _, ok := out[d.ID()]; !ok {
					out[d.ID()] = e.Seq
				}
			}
		}
	}
	return out
}

// When each member of next joined, from what was recorded with prev (since) and the entries of
// next after prev's head: a key removed and added again joins at its new add. Where next does not
// continue prev without a gap, what happened in between is unknown, so nothing recorded with prev
// carries over.
func JoinedAcross(since map[DeviceID]uint32, prev, next []RosterEntry) map[DeviceID]uint32 {
	if len(prev) == 0 || len(next) == 0 {
		return nil
	}
	last := prev[len(prev)-1].Seq
	if next[0].Seq > last+1 {
		return nil
	}
	var seed map[DeviceID]uint32
	if base := prev[0]; base.Op == RosterCheckpoint {
		for _, d := range base.Devices {
			if s, ok := since[d.ID()]; ok && s < base.Seq {
				if seed == nil {
					seed = map[DeviceID]uint32{}
				}
				seed[d.ID()] = s
			}
		}
	}
	j := joinedAfter(seed, prev)
	var rest []RosterEntry
	for _, e := range next {
		if e.Seq > last {
			rest = append(rest, e)
		}
	}
	return joinedAfter(j, rest)
}

// Pin replaces what is held with a verified chain; this is what lem approve does.
func (p *PinnedRoster) Pin(entries []RosterEntry) error { return p.PinSince(entries, nil) }

// PinSince pins entries with what this machine itself recorded of when each member it holds
// joined, as Keep was given it: a restart then forgets no membership it had seen, so a tab
// delegated under a head older than the chain kept is taken after a restart as before it. Only
// a member of the chain's first entry, a checkpoint, takes an earlier sequence from since;
// every add and remove the chain holds is judged from the chain.
func (p *PinnedRoster) PinSince(entries []RosterEntry, since map[DeviceID]uint32) error {
	head, err := VerifyRoster(entries)
	if err != nil {
		return err
	}
	entries = TrimRoster(entries)
	hashes, err := RosterHashes(entries)
	if err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pinned, p.head, p.hashes = true, head, hashes
	p.entries = append([]RosterEntry(nil), entries...)
	var seed map[DeviceID]uint32
	if base := entries[0]; base.Op == RosterCheckpoint {
		for _, d := range base.Devices {
			if s, ok := since[d.ID()]; ok && s < base.Seq {
				if seed == nil {
					seed = map[DeviceID]uint32{}
				}
				seed[d.ID()] = s
			}
		}
	}
	p.joined = joinedAfter(seed, entries)
	return nil
}

func (p *PinnedRoster) Unpin() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pinned, p.head, p.entries, p.hashes, p.joined = false, RosterHead{}, nil, nil, nil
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

func (p *PinnedRoster) hashAtLocked(seq uint32) ([32]byte, bool) {
	if !p.pinned || len(p.entries) == 0 || seq < p.entries[0].Seq || seq > p.head.Seq {
		return [32]byte{}, false
	}
	return p.hashes[seq-p.entries[0].Seq], true
}

// Whether entries are the held roster or its beginning: every one of them is the entry held at
// its sequence, and the last is no later than the head. Entries from before what is kept are
// not known, so not held.
func (p *PinnedRoster) Holds(entries []RosterEntry) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.pinned || len(entries) == 0 {
		return false
	}
	for _, e := range entries {
		h, err := e.Hash()
		at, ok := p.hashAtLocked(e.Seq)
		if err != nil || !ok || h != at {
			return false
		}
	}
	return true
}

func (p *PinnedRoster) RosterHashAt(seq uint32) ([32]byte, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.hashAtLocked(seq)
}

// Whether id has been on the roster at every head from seq to the one held: no entry since
// added or removed it. A proof or a delegation signed under seq by a browser removed since, and
// added again, is not taken: removing a browser ends what it signed before.
func (p *PinnedRoster) MemberSince(id DeviceID, seq uint32) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.pinned || seq > p.head.Seq {
		return false
	}
	if _, ok := p.head.Member(id); !ok {
		return false
	}
	from, ok := p.joined[id]
	return ok && from <= seq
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
	all := TrimRoster(append(append([]RosterEntry(nil), p.entries...), entries...))
	hashes, err := RosterHashes(all)
	if err != nil {
		return false
	}
	joined := joinedAfter(p.joined, entries)
	if p.Keep != nil && p.Keep(all, joined) != nil {
		return false
	}
	p.head, p.entries, p.hashes = next, all, hashes
	p.joined = joined
	return true
}

func (p *PinnedRoster) RosterFork(seq uint32, theirs [32]byte, by DeviceID) {
	if p.Fork != nil {
		p.Fork(seq, theirs, by)
	}
}
