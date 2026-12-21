// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/sha256"
	"fmt"
	"strings"
)

// The roster's removes, checkpoints and machines, and the account key: boxed to each member's
// box key and rotated at a removal, and the notes sealed under it. Built from the standard library
// alone; internal/protocol must verify or refuse every entry, and the dashboard must also open
// every box and note.

type rosterFile struct {
	Comment  string          `json:"$comment"`
	Root     string          `json:"root_hex"`
	Members  []rosterMember  `json:"members"`
	Accounts []rosterAccount `json:"account_keys"`
	Chain    []rosterLink    `json:"chain"`
	Refused  []rosterRefused `json:"refused"`
	Ack      rosterAck       `json:"ack"`
}

// The machine of the chain acknowledging its head, after one replace.
type rosterAck struct {
	MachineID string `json:"machine_id"`
	KV        uint32 `json:"kv"`
	PN        uint32 `json:"pn"`
	Seq       uint32 `json:"rs"`
	Hash      string `json:"rh_hex"`
	Pub       string `json:"machine_pub_hex"`
	Message   string `json:"message_hex"`
	Sig       string `json:"sig_hex"`
}

type rosterMember struct {
	Label  string `json:"label"`
	SigD   string `json:"sig_d_hex"`
	SigPub string `json:"sig_pub_hex"`
	DK     string `json:"dk_hex"`
	BoxD   string `json:"box_d_hex"`
	BoxPub string `json:"box_pub_hex"`
	sig    deviceKeyCase
	box    *ecdh.PrivateKey
}

type rosterAccount struct {
	Epoch uint32 `json:"epoch"`
	Key   string `json:"key_hex"`
}

type rosterLink struct {
	Entry   string `json:"entry_json"`
	Message string `json:"message_hex"`
	Hash    string `json:"hash_hex"`
	// The note's plaintext, as the entry's maker sealed it; empty with no note.
	Note string `json:"note_plain"`
	// Who each box is to, and the epoch of the account key in it.
	Boxes []rosterBoxOpen `json:"boxes"`
	// After this entry: who is on the roster, by dk, and the epoch.
	Members []string `json:"members_after"`
	Epoch   uint32   `json:"epoch_after"`
}

type rosterBoxOpen struct {
	To    string `json:"to_hex"`
	Epoch uint32 `json:"epoch"`
}

type rosterRefused struct {
	ID    string `json:"id"`
	Note  string `json:"note"`
	After int    `json:"after"`
	Entry string `json:"entry_json"`
}

type rEntry struct {
	seq, epoch uint32
	prev       []byte
	op         string
	devices    []*rosterMember
	machine    *struct {
		id  string
		key []byte
		mkv uint32
	}
	boxes  [][2][]byte // to, sealed
	by     *rosterMember
	note   []byte
	signer *rosterMember
}

func zeros(n int) []byte { return make([]byte, n) }

func boxPub(m *rosterMember) []byte {
	if m.box == nil {
		return zeros(65)
	}
	return m.box.PublicKey().Bytes()
}

func (e rEntry) message(root []byte) []byte {
	devs := u16(len(e.devices))
	for _, d := range e.devices {
		devs = cat(devs, d.sig.pub, boxPub(d))
	}
	boxes := u16(len(e.boxes))
	for _, b := range e.boxes {
		h := sha256.Sum256(b[1])
		boxes = cat(boxes, b[0], h[:])
	}
	m := cat(dTag("lem-roster-v1"), root, u32(e.seq), e.prev, str16(e.op), devs, u32(e.epoch), boxes, e.by.sig.dk[:])
	if e.machine != nil {
		m = cat(m, str16(e.machine.id), e.machine.key, u32(e.machine.mkv))
	}
	if e.note != nil {
		h := sha256.Sum256(e.note)
		m = cat(m, h[:])
	}
	return m
}

func (e rEntry) json(root, sig []byte) string {
	dev := func(d *rosterMember) string {
		return fmt.Sprintf(`{"sig":%q,"box":%q}`, b64(d.sig.pub), b64(boxPub(d)))
	}
	var b strings.Builder
	fmt.Fprintf(&b, `{"root":%q,"seq":%d,"prev":%q,"op":%q,`, b64(root), e.seq, b64(e.prev), e.op)
	switch {
	case e.op == "checkpoint":
		ds := make([]string, len(e.devices))
		for i, d := range e.devices {
			ds[i] = dev(d)
		}
		fmt.Fprintf(&b, `"members":[%s],`, strings.Join(ds, ","))
	case e.machine != nil:
		fmt.Fprintf(&b, `"machine":{"id":%q,"key":%q,"mkv":%d},`, e.machine.id, b64(e.machine.key), e.machine.mkv)
	default:
		fmt.Fprintf(&b, `"device":%s,`, dev(e.devices[0]))
	}
	bs := make([]string, len(e.boxes))
	for i, x := range e.boxes {
		bs[i] = fmt.Sprintf(`{"to":%q,"sealed":%q}`, b64(x[0]), b64(x[1]))
	}
	fmt.Fprintf(&b, `"epoch":%d,"boxes":[%s],"by":%q,`, e.epoch, strings.Join(bs, ","), b64(e.by.sig.dk[:]))
	if e.note != nil {
		fmt.Fprintf(&b, `"note":%q,`, b64(e.note))
	}
	fmt.Fprintf(&b, `"sig":%q}`, b64(sig))
	return b.String()
}

func gcmOf(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// The account key sealed to one member's box key: an ephemeral ECDH key, HKDF-SHA-256 over the
// shared secret with salt ep ‖ the recipient's key, AES-256-GCM, as app.discover seals.
func sealBox(label string, to *rosterMember, root []byte, epoch uint32, a []byte) ([]byte, error) {
	e, err := ecdh.P256().NewPrivateKey(seedOf(label))
	if err != nil {
		return nil, err
	}
	z, err := e.ECDH(to.box.PublicKey())
	if err != nil {
		return nil, err
	}
	ep, rp := e.PublicKey().Bytes(), to.box.PublicKey().Bytes()
	info := string(cat(dTag("lem-roster-box-v1"), root, u32(epoch), to.sig.dk[:]))
	okm, err := hkdf.Key(sha256.New, z, cat(ep, rp), info, 44)
	if err != nil {
		return nil, err
	}
	g, err := gcmOf(okm[:32])
	if err != nil {
		return nil, err
	}
	return g.Seal(append([]byte{}, ep...), okm[32:], a, nil), nil
}

// A note: nonce[12] ‖ AES-256-GCM under HKDF-SHA-256(A, salt root, info lem-roster-note-v1 ‖ 0x00
// ‖ u32 seq).
func sealNote(label string, root []byte, seq uint32, a []byte, plain string) ([]byte, error) {
	k, err := hkdf.Key(sha256.New, a, root, string(cat(dTag("lem-roster-note-v1"), u32(seq))), 32)
	if err != nil {
		return nil, err
	}
	g, err := gcmOf(k)
	if err != nil {
		return nil, err
	}
	nonce := seedOf(label)[:12]
	return g.Seal(append([]byte{}, nonce...), nonce, []byte(plain), nil), nil
}

func rosterMemberOf(label string, withBox bool) (*rosterMember, error) {
	sig, err := p256Signer("lem test vectors: roster " + label)
	if err != nil {
		return nil, err
	}
	m := &rosterMember{Label: label, SigD: sig.D, SigPub: sig.Pub, DK: sig.DK, sig: sig}
	if withBox {
		k, err := ecdh.P256().NewPrivateKey(seedOf("lem test vectors: roster box " + label))
		if err != nil {
			return nil, err
		}
		m.box, m.BoxD, m.BoxPub = k, hx(seedOf("lem test vectors: roster box "+label)), hx(k.PublicKey().Bytes())
	}
	return m, nil
}

func rosterVectors() (*rosterFile, error) {
	root := seedOf("lem test vectors: roster v1 root")
	a, err := rosterMemberOf("a", true)
	if err != nil {
		return nil, err
	}
	b, err := rosterMemberOf("b", true)
	if err != nil {
		return nil, err
	}
	c, err := rosterMemberOf("c", true)
	if err != nil {
		return nil, err
	}
	a0, a1, a2 := seedOf("lem test vectors: account key 0"), seedOf("lem test vectors: account key 1"), seedOf("lem test vectors: account key 2")
	f := &rosterFile{
		Comment: "The roster's ops and the account key. Signatures are ECDSA P-256 over SHA-256 as r ‖ s (RFC 6979). " +
			"A box is ep[65] ‖ AES-256-GCM(A) with key and nonce the 44 bytes of HKDF-SHA-256(ECDH(e, box), salt ep ‖ box, " +
			"info lem-roster-box-v1 ‖ 0x00 ‖ root ‖ u32 epoch ‖ to). A note is nonce[12] ‖ AES-256-GCM under " +
			"HKDF-SHA-256(A_epoch, salt root, info lem-roster-note-v1 ‖ 0x00 ‖ u32 seq). Each chain entry extends the one before; " +
			"each refused entry is refused after the first `after` entries of the chain.",
		Root: hx(root), Members: []rosterMember{*a, *b, *c},
		Accounts: []rosterAccount{{0, hx(a0)}, {1, hx(a1)}, {2, hx(a2)}},
	}
	key := map[uint32][]byte{0: a0, 1: a1, 2: a2}
	prev := zeros(32)
	var hashes [][]byte
	members := []*rosterMember{}
	epoch := uint32(0)
	build := func(e rEntry, notePlain, noteLabel string, boxTo []*rosterMember, boxLabel string) (rEntry, error) {
		e.prev, e.seq = prev, uint32(len(hashes))
		for i, to := range boxTo {
			s, err := sealBox(fmt.Sprintf("%s %d", boxLabel, i), to, root, e.epoch, key[e.epoch])
			if err != nil {
				return e, err
			}
			e.boxes = append(e.boxes, [2][]byte{to.sig.dk[:], s})
		}
		if notePlain != "" {
			n, err := sealNote(noteLabel, root, e.seq, key[e.epoch], notePlain)
			if err != nil {
				return e, err
			}
			e.note = n
		}
		return e, nil
	}
	push := func(e rEntry, notePlain string, after []*rosterMember, ep uint32) error {
		m := e.message(root)
		sig, err := p1363(e.signer.sig.priv, m)
		if err != nil {
			return err
		}
		h := sha256.Sum256(m)
		link := rosterLink{Entry: e.json(root, sig), Message: hx(m), Hash: hx(h[:]), Note: notePlain, Epoch: ep, Boxes: []rosterBoxOpen{}}
		for _, x := range e.boxes {
			link.Boxes = append(link.Boxes, rosterBoxOpen{To: hx(x[0]), Epoch: e.epoch})
		}
		for _, mm := range after {
			link.Members = append(link.Members, mm.DK)
		}
		f.Chain = append(f.Chain, link)
		hashes, prev, members, epoch = append(hashes, h[:]), h[:], after, ep
		return nil
	}
	refuse := func(id, note string, e rEntry) {
		m := e.message(root)
		sig, _ := p1363(e.signer.sig.priv, m)
		f.Refused = append(f.Refused, rosterRefused{ID: id, Note: note, After: len(hashes), Entry: e.json(root, sig)})
	}
	type step struct {
		e     rEntry
		note  string
		boxTo []*rosterMember
		after []*rosterMember
	}
	machine := &struct {
		id  string
		key []byte
		mkv uint32
	}{"m_01JDX5Q0Z8K3M4N5P6R7S8T9MD", seedOf("lem test vectors: machine key"), 1}
	steps := []step{
		{rEntry{op: "add", devices: []*rosterMember{a}, by: a, signer: a}, `{"name":"Firefox on Linux","at":1766300000000}`, []*rosterMember{a}, []*rosterMember{a}},
		{rEntry{op: "add", devices: []*rosterMember{b}, by: a, signer: a}, `{"name":"Safari on iPhone","at":1766300060000}`, []*rosterMember{b}, []*rosterMember{a, b}},
		{rEntry{op: "machine", machine: machine, by: b, signer: b}, `{"name":"workstation","at":1766300120000}`, nil, []*rosterMember{a, b}},
		{rEntry{op: "add", devices: []*rosterMember{c}, by: a, signer: a}, `{"name":"Chrome on macOS","at":1766300180000}`, []*rosterMember{c}, []*rosterMember{a, b, c}},
	}
	for i, s := range steps {
		e, err := build(s.e, s.note, fmt.Sprintf("note %d", i), s.boxTo, fmt.Sprintf("box %d", i))
		if err != nil {
			return nil, err
		}
		if i == 3 {
			// Before the removal: what a holder at seq 3 refuses.
			unboxed, _ := build(rEntry{op: "add", devices: []*rosterMember{c}, by: a, signer: a}, "", "", nil, "")
			refuse("add-no-box", "an add boxes the account key to the browser it adds", unboxed)
			keyless := *c
			keyless.box = nil
			bad, _ := build(rEntry{op: "add", devices: []*rosterMember{&keyless}, by: a, signer: a}, "", "", nil, "")
			bad.boxes = [][2][]byte{{c.sig.dk[:], []byte{1, 2, 3}}}
			refuse("no-box-key", "every member has a box key: 65 zero bytes is no key", bad)
			nobox, _ := build(rEntry{op: "add", devices: []*rosterMember{b}, by: a, signer: a}, "", "", nil, "")
			refuse("already-a-member", "a browser already on the roster", nobox)
		}
		if err := push(e, s.note, s.after, epoch); err != nil {
			return nil, err
		}
	}
	// The removal of b by a: the account key of epoch 1, boxed to a and c.
	rm, err := build(rEntry{op: "remove", devices: []*rosterMember{b}, epoch: 1, by: a, signer: a}, `{"at":1766300240000}`, "note 4", []*rosterMember{a, c}, "box 4")
	if err != nil {
		return nil, err
	}
	sameEpoch, _ := build(rEntry{op: "remove", devices: []*rosterMember{b}, epoch: 0, by: a, signer: a}, "", "", nil, "")
	refuse("remove-same-epoch", "a removal raises the epoch by one", sameEpoch)
	noBox, _ := build(rEntry{op: "remove", devices: []*rosterMember{b}, epoch: 1, by: a, signer: a}, "", "", []*rosterMember{a}, "nobox")
	refuse("remove-no-box", "a removal boxes the new account key to every remaining member", noBox)
	stripped := rm
	stripped.note = nil
	m := rm.message(root)
	sig, _ := p1363(a.sig.priv, m)
	f.Refused = append(f.Refused, rosterRefused{ID: "note-dropped", Note: "the note is signed: a relay cannot drop it", After: len(hashes), Entry: stripped.json(root, sig)})
	if err := push(rm, `{"at":1766300240000}`, []*rosterMember{a, c}, 1); err != nil {
		return nil, err
	}
	// After the removal: b signs, and is nobody.
	// Well formed in every way but who signs it: its own box, the current epoch.
	back, _ := build(rEntry{op: "add", devices: []*rosterMember{b}, epoch: 1, by: b, signer: b}, "", "", []*rosterMember{b}, "back")
	refuse("removed-adds-itself", "a removed browser cannot add itself back", back)
	ma, _ := build(rEntry{op: "remove", devices: []*rosterMember{a}, epoch: 2, by: b, signer: b}, "", "", nil, "")
	refuse("removed-removes-remover", "a removed browser cannot remove anyone", ma)
	cp, _ := build(rEntry{op: "checkpoint", devices: []*rosterMember{a, c}, epoch: 1, by: a, signer: a}, "", "", []*rosterMember{a, c}, "cp")
	refuse("checkpoint-at-5", "a checkpoint is at every 32nd sequence and nowhere else", cp)
	// a removes c, and is the only member left.
	rc, err := build(rEntry{op: "remove", devices: []*rosterMember{c}, epoch: 2, by: a, signer: a}, `{"at":1766300300000}`, "note 5", []*rosterMember{a}, "box 5")
	if err != nil {
		return nil, err
	}
	if err := push(rc, `{"at":1766300300000}`, []*rosterMember{a}, 2); err != nil {
		return nil, err
	}
	last, _ := build(rEntry{op: "remove", devices: []*rosterMember{a}, epoch: 3, by: a, signer: a}, "", "", nil, "")
	refuse("removes-the-last", "never the last: a browser alone cannot remove itself, so no roster is left with nobody", last)
	// Valid in every way, a adding b back, but signed with the high s.
	again, err := build(rEntry{op: "add", devices: []*rosterMember{b}, epoch: 2, by: a, signer: a}, "", "", []*rosterMember{b}, "again")
	if err != nil {
		return nil, err
	}
	{
		m := again.message(root)
		sig, _ := p1363(a.sig.priv, m)
		f.Refused = append(f.Refused, rosterRefused{ID: "high-s-twin", Note: "an entry valid but for its signature's high s, (r, n−s): only the low s is taken", After: len(hashes), Entry: again.json(root, highS(sig))})
	}
	_ = members
	{
		key := ed25519.NewKeyFromSeed(seedOf("lem test vectors: machine ack key"))
		last := len(hashes) - 1
		m := cat(dTag("lem-roster-ack-v1"), str16(machine.id), u32(machine.mkv), u32(1), root, u32(uint32(last)), hashes[last])
		f.Ack = rosterAck{MachineID: machine.id, KV: machine.mkv, PN: 1, Seq: uint32(last), Hash: hx(hashes[last]),
			Pub: hx(key.Public().(ed25519.PublicKey)), Message: hx(m), Sig: hx(ed25519.Sign(key, m))}
	}
	return f, nil
}
