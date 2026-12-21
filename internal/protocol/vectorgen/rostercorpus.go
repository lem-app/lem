// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"crypto/elliptic"
	"crypto/sha256"
	"fmt"
	"math/big"
	"strings"
)

// One corpus of chains, valid and invalid, that the engine and the dashboard must judge alike:
// a chain one side takes and the other refuses freezes whoever holds the stricter one at the head
// before it. Each case is chains[chain][from:to] followed by extra.

type corpusFile struct {
	Comment string              `json:"$comment"`
	Chains  map[string][]string `json:"chains"`
	Cases   []corpusCase        `json:"cases"`
}

type corpusCase struct {
	ID    string   `json:"id"`
	Note  string   `json:"note"`
	Chain string   `json:"chain"`
	From  int      `json:"from"`
	To    int      `json:"to"`
	Extra []string `json:"extra"`
	OK    bool     `json:"ok"`
}

type machinePin = struct {
	id  string
	key []byte
	mkv uint32
}

// A chain being built, its entries signed as they are added.
type chainB struct {
	root   []byte
	texts  []string
	hashes [][]byte
	prev   []byte
	tag    string
}

// The chain as it was after its first k entries, to build on.
func (c *chainB) upTo(k int) *chainB {
	out := &chainB{root: c.root, texts: c.texts[:k:k], hashes: c.hashes[:k:k], prev: zeros(32), tag: c.tag}
	if k > 0 {
		out.prev = c.hashes[k-1]
	}
	return out
}

func (c *chainB) key(epoch uint32) []byte {
	return seedOf(fmt.Sprintf("lem corpus %s account key %d", c.tag, epoch))
}

// e at the next sequence, after the chain's last entry, its boxes sealed to boxTo.
func (c *chainB) at(e rEntry, boxTo ...*rosterMember) rEntry {
	e.seq, e.prev = uint32(len(c.texts)), c.prev
	for i, to := range boxTo {
		s, err := sealBox(fmt.Sprintf("corpus %s %d %d", c.tag, e.seq, i), to, c.root, e.epoch, c.key(e.epoch))
		if err != nil {
			panic(err)
		}
		e.boxes = append(e.boxes, [2][]byte{to.sig.dk[:], s})
	}
	return e
}

func (c *chainB) text(e rEntry) string {
	sig, err := p1363(e.signer.sig.priv, e.message(c.root))
	if err != nil {
		panic(err)
	}
	return e.json(c.root, sig)
}

func (c *chainB) push(e rEntry) {
	c.texts = append(c.texts, c.text(e))
	h := sha256.Sum256(e.message(c.root))
	c.prev = h[:]
	c.hashes = append(c.hashes, h[:])
}

func member(label string) *rosterMember {
	m, err := rosterMemberOf("corpus "+label, true)
	if err != nil {
		panic(err)
	}
	return m
}

func pin(label string, key []byte) *machinePin {
	return &machinePin{id: "m_" + label, key: key, mkv: 1}
}

func rosterCorpus(v *rosterFile) *corpusFile {
	f := &corpusFile{
		Comment: "Chains the engine and the dashboard must judge alike, each case chains[chain][from:to] then extra, " +
			"verified as a whole: ok is whether it is taken.",
		Chains: map[string][]string{},
	}
	add := func(id, note, chain string, from, to int, ok bool, extra ...string) {
		if extra == nil {
			extra = []string{}
		}
		f.Cases = append(f.Cases, corpusCase{ID: id, Note: note, Chain: chain, From: from, To: to, Extra: extra, OK: ok})
	}

	// The vectors' own chain and the entries they refuse.
	var vec []string
	for _, l := range v.Chain {
		vec = append(vec, l.Entry)
	}
	f.Chains["vectors"] = vec
	for i := range vec {
		add(fmt.Sprintf("vectors-first-%d", i+1), "the vectors' chain, its first entries", "vectors", 0, i+1, true)
	}
	for _, r := range v.Refused {
		add("vectors-"+r.ID, r.Note, "vectors", 0, r.After, false, r.Entry)
	}

	// A short chain: a adds b, b pins a machine, a adds c, a removes b.
	a, b, c, d := member("a"), member("b"), member("c"), member("d")
	s := &chainB{root: seedOf("lem corpus short root"), prev: zeros(32), tag: "short"}
	s.push(s.at(rEntry{op: "add", devices: []*rosterMember{a}, by: a, signer: a}, a))
	s.push(s.at(rEntry{op: "add", devices: []*rosterMember{b}, by: a, signer: a}, b))
	s.push(s.at(rEntry{op: "machine", machine: pin("one", seedOf("corpus machine one")), by: b, signer: b}))
	s.push(s.at(rEntry{op: "add", devices: []*rosterMember{c}, by: a, signer: a}, c))
	s.push(s.at(rEntry{op: "remove", devices: []*rosterMember{b}, epoch: 1, by: a, signer: a}, a, c))
	f.Chains["short"] = s.texts
	for i := range s.texts {
		add(fmt.Sprintf("short-first-%d", i+1), "a valid chain, its first entries", "short", 0, i+1, true)
	}
	// What follows the third entry (b has pinned a machine; a and b are members, epoch 0).
	at3 := s.upTo(3)
	after := func(id, note string, ok bool, e rEntry, boxTo ...*rosterMember) {
		add(id, note, "short", 0, 3, ok, at3.text(at3.at(e, boxTo...)))
	}
	afterText := func(id, note string, ok bool, text string) { add(id, note, "short", 0, 3, ok, text) }
	mach := func(p *machinePin) rEntry { return rEntry{op: "machine", machine: p, by: a, signer: a} }
	addC := rEntry{op: "add", devices: []*rosterMember{c}, by: a, signer: a}

	after("machine-ok", "a machine pinned by a member", true, mach(pin("two", seedOf("corpus machine two"))))
	after("machine-zero-key", "a machine's key of 32 zero bytes is no key", false, mach(pin("two", zeros(32))))
	after("machine-mkv-0", "a machine's key version starts at 1", false, rEntry{op: "machine", machine: &machinePin{"m_two", seedOf("corpus machine two"), 0}, by: a, signer: a})
	after("machine-id-space", "a machine id is printable ASCII without space", false, mach(&machinePin{"m two", seedOf("corpus machine two"), 1}))
	after("machine-id-64", "a machine id of 64 characters", true, mach(&machinePin{strings.Repeat("m", 64), seedOf("corpus machine two"), 1}))
	after("machine-id-65", "a machine id of more than 64 characters", false, mach(&machinePin{strings.Repeat("m", 65), seedOf("corpus machine two"), 1}))
	after("machine-id-empty", "a machine id is not empty", false, mach(&machinePin{"", seedOf("corpus machine two"), 1}))
	after("machine-box", "a machine entry boxes nothing", false, mach(pin("two", seedOf("corpus machine two"))), a)
	after("machine-new-epoch", "a machine entry keeps the epoch", false, rEntry{op: "machine", machine: pin("two", seedOf("corpus machine two")), epoch: 1, by: a, signer: a})
	m2 := at3.text(at3.at(mach(pin("two", seedOf("corpus machine two")))))
	afterText("boxes-missing", "every member of an entry is present, boxes too, even when empty", false, strings.Replace(m2, `"boxes":[],`, "", 1))
	afterText("extra-member", "nothing but the entry's members", false, strings.Replace(m2, `"by":`, `"x":1,"by":`, 1))
	afterText("duplicate-member", "a member named twice", false, strings.Replace(m2, `"epoch":0,`, `"epoch":0,"epoch":0,`, 1))
	afterText("space", "a space between tokens", true, strings.Replace(m2, `"seq":3,`, `"seq": 3,`, 1))
	afterText("non-ascii", "a value outside ASCII", false, strings.Replace(m2, `"m_two"`, `"m_twö"`, 1))
	afterText("tab", "a tab between tokens", true, strings.Replace(m2, `"seq":3,`, "\"seq\":\t3,", 1))
	afterText("newline", "a newline at the end", true, m2+"\n")
	afterText("seq-fraction", "a whole number written as a fraction", false, strings.Replace(m2, `"seq":3,`, `"seq":3.0,`, 1))
	afterText("seq-exponent", "a whole number written with an exponent", false, strings.Replace(m2, `"seq":3,`, `"seq":3e0,`, 1))
	afterText("seq-leading-zero", "a number with a leading zero", false, strings.Replace(m2, `"seq":3,`, `"seq":03,`, 1))
	afterText("seq-string", "a number written as a string", false, strings.Replace(m2, `"seq":3,`, `"seq":"3",`, 1))
	afterText("seq-negative", "a negative number", false, strings.Replace(m2, `"seq":3,`, `"seq":-3,`, 1))
	afterText("not-an-object", "an array", false, "["+m2+"]")
	afterText("nested-too-deep", "a member nested deeper than an entry has", false, strings.Replace(m2, `"mkv":1}`, `"mkv":1,"x":{"y":{"z":{}}}}`, 1))
	sigAt := strings.LastIndex(m2, `"sig":"`) + len(`"sig":"`)
	afterText("sig-short", "a signature of 63 bytes", false, m2[:sigAt]+b64(zeros(63))+`"}`)
	afterText("sig-zero", "a signature of 64 zero bytes", false, m2[:sigAt]+b64(zeros(64))+`"}`)
	afterText("sig-padded", "base64url without padding", false, strings.Replace(m2, `"}`, `="}`, 1))
	{
		e := at3.at(mach(pin("two", seedOf("corpus machine two"))))
		sig, _ := p1363(a.sig.priv, e.message(at3.root))
		afterText("high-s", "the high s of a valid signature", false, e.json(at3.root, highS(sig)))
	}
	{
		e := at3.at(mach(pin("two", seedOf("corpus machine two"))))
		e.seq = 4
		afterText("seq-ahead", "an entry one past the next", false, at3.text(e))
		e = at3.at(mach(pin("two", seedOf("corpus machine two"))))
		e.prev = seedOf("not the head")
		afterText("prev-other", "prev is the hash of the entry before", false, at3.text(e))
		other := at3.upTo(3)
		other.root = seedOf("another root")
		afterText("root-other", "one root for the whole chain", false, other.text(other.at(mach(pin("two", seedOf("corpus machine two"))))))
	}
	after("signer-not-member", "signed by a browser never added", false, rEntry{op: "machine", machine: pin("two", seedOf("corpus machine two")), by: d, signer: d})
	after("remove-by-non-member", "a removal signed by a browser never added", false, rEntry{op: "remove", devices: []*rosterMember{b}, epoch: 1, by: d, signer: d}, a)
	{
		at5 := s.upTo(5)
		add("remove-by-removed", "a removal signed by a browser removed before", "short", 0, 5, false,
			at5.text(at5.at(rEntry{op: "remove", devices: []*rosterMember{c}, epoch: 2, by: b, signer: b}, a)))
		add("remove-after-removal-ok", "the same removal by a member", "short", 0, 5, true,
			at5.text(at5.at(rEntry{op: "remove", devices: []*rosterMember{c}, epoch: 2, by: a, signer: a}, a)))
	}
	{
		one := at3.at(mach(pin("two", seedOf("corpus machine two"))))
		two := at3.at(mach(pin("three", seedOf("corpus machine three"))))
		add("same-seq-twins", "two entries at one sequence, each valid alone", "short", 0, 3, false, at3.text(one), at3.text(two))
		e := at3.at(mach(pin("two", seedOf("corpus machine two"))))
		sig, _ := p1363(a.sig.priv, e.message(at3.root))
		n := elliptic.P256().Params().N
		rn := append(n.FillBytes(make([]byte, 32)), sig[32:]...)
		afterText("r-is-n", "a signature's r at or past the group order", false, e.json(at3.root, rn))
		sn := append(append([]byte(nil), sig[:32]...), n.FillBytes(make([]byte, 32))...)
		afterText("s-is-n", "a signature's s at or past the group order", false, e.json(at3.root, sn))
		rPlus := new(big.Int).Add(new(big.Int).SetBytes(sig[:32]), n)
		if rPlus.BitLen() <= 256 {
			afterText("r-plus-n", "r + n, the same point's x, past the group order", false, e.json(at3.root, append(rPlus.FillBytes(make([]byte, 32)), sig[32:]...)))
		}
	}
	after("by-not-signer", "by names a member, another key signs", false, rEntry{op: "machine", machine: pin("two", seedOf("corpus machine two")), by: a, signer: b})
	after("add-ok", "a member adds a browser, boxed to it", true, addC, c)
	after("add-no-box", "an add boxes the account key to the browser it adds", false, addC)
	after("add-box-to-other", "the box is to the browser added", false, addC, a)
	after("add-two-boxes", "one box for one browser", false, addC, c, a)
	after("add-new-epoch", "an add keeps the epoch", false, rEntry{op: "add", devices: []*rosterMember{c}, epoch: 1, by: a, signer: a}, c)
	after("add-member", "a browser already on the roster", false, rEntry{op: "add", devices: []*rosterMember{b}, by: a, signer: a}, b)
	after("add-two", "one browser per add", false, rEntry{op: "add", devices: []*rosterMember{c, d}, by: a, signer: a}, c, d)
	{
		z := *c
		z.sig = deviceKeyCase{pub: zeros(65), dk: sha256.Sum256(zeros(65))}
		after("add-zero-sig-key", "a signing key of 65 zero bytes is no key", false, rEntry{op: "add", devices: []*rosterMember{&z}, by: a, signer: a}, &z)
		off := append([]byte{4}, []byte(strings.Repeat("\x01", 64))...)
		o := *c
		o.sig = deviceKeyCase{pub: off, dk: sha256.Sum256(off)}
		after("add-off-curve-sig-key", "a signing key off the curve", false, rEntry{op: "add", devices: []*rosterMember{&o}, by: a, signer: a}, &o)
		nb := *c
		nb.box = nil
		e := at3.at(rEntry{op: "add", devices: []*rosterMember{&nb}, by: a, signer: a})
		e.boxes = [][2][]byte{{c.sig.dk[:], []byte{1, 2, 3}}}
		afterText("add-zero-box-key", "a box key of 65 zero bytes is no key", false, at3.text(e))
	}
	after("checkpoint-early", "a checkpoint at every 32nd sequence and nowhere else", false, rEntry{op: "checkpoint", devices: []*rosterMember{a, b}, by: a, signer: a}, a, b)
	after("op-unknown", "add, remove, checkpoint or machine", false, rEntry{op: "rename", devices: []*rosterMember{c}, by: a, signer: a}, c)
	after("remove-ok", "a member removes another, boxed to the rest", true, rEntry{op: "remove", devices: []*rosterMember{b}, epoch: 1, by: a, signer: a}, a)
	after("remove-self", "a member removes itself", true, rEntry{op: "remove", devices: []*rosterMember{a}, epoch: 1, by: a, signer: a}, b)
	after("remove-same-epoch", "a removal raises the epoch by one", false, rEntry{op: "remove", devices: []*rosterMember{b}, by: a, signer: a}, a)
	after("remove-two-epochs", "by one exactly", false, rEntry{op: "remove", devices: []*rosterMember{b}, epoch: 2, by: a, signer: a}, a)
	after("remove-no-box", "the new key boxed to every remaining member", false, rEntry{op: "remove", devices: []*rosterMember{b}, epoch: 1, by: a, signer: a})
	after("remove-box-to-removed", "never to the removed", false, rEntry{op: "remove", devices: []*rosterMember{b}, epoch: 1, by: a, signer: a}, a, b)
	after("remove-non-member", "only a member is removed", false, rEntry{op: "remove", devices: []*rosterMember{c}, epoch: 1, by: a, signer: a}, a, b)
	{
		other := *b
		other.box = c.box
		after("remove-other-box-key", "the member as it is on the roster, both keys", false, rEntry{op: "remove", devices: []*rosterMember{&other}, epoch: 1, by: a, signer: a}, a)
	}
	{
		e := at3.at(mach(pin("two", seedOf("corpus machine two"))))
		e.note = []byte{}
		afterText("note-empty", "a note is 1 to 512 bytes", false, at3.text(e))
		e.note = make([]byte, 512)
		afterText("note-512", "a note of 512 bytes", true, at3.text(e))
		e.note = make([]byte, 513)
		afterText("note-513", "a note of more than 512 bytes", false, at3.text(e))
		e = at3.at(addC, c)
		e.boxes[0][1] = make([]byte, 257)
		afterText("box-257", "a box is 1 to 256 bytes", false, at3.text(e))
		e.boxes[0][1] = []byte{}
		afterText("box-empty", "an empty box", false, at3.text(e))
	}

	// The first entry alone.
	g := &chainB{root: seedOf("lem corpus genesis root"), prev: zeros(32), tag: "genesis"}
	first := func(id, note string, ok bool, e rEntry, boxTo ...*rosterMember) {
		add(id, note, "short", 0, 0, ok, g.text(g.at(e, boxTo...)))
	}
	first("first-ok", "a browser adds itself", true, rEntry{op: "add", devices: []*rosterMember{a}, by: a, signer: a}, a)
	first("first-by-other", "the first entry is signed by the browser it adds", false, rEntry{op: "add", devices: []*rosterMember{a}, by: b, signer: b}, a)
	first("first-no-box", "and boxes the first account key to it", false, rEntry{op: "add", devices: []*rosterMember{a}, by: a, signer: a})
	first("first-epoch-1", "at epoch 0", false, rEntry{op: "add", devices: []*rosterMember{a}, epoch: 1, by: a, signer: a}, a)
	first("first-machine", "the first entry is an add", false, rEntry{op: "machine", machine: pin("one", seedOf("corpus machine one")), by: a, signer: a})
	first("first-remove", "the first entry is an add", false, rEntry{op: "remove", devices: []*rosterMember{a}, epoch: 1, by: a, signer: a}, a)
	{
		e := g.at(rEntry{op: "add", devices: []*rosterMember{a}, by: a, signer: a}, a)
		e.seq = 1
		add("first-seq-1", "the first entry is at sequence 0", "short", 0, 0, false, g.text(e))
		e.seq, e.prev = 0, seedOf("not zero")
		add("first-prev", "and its prev is 32 zero bytes", "short", 0, 0, false, g.text(e))
	}

	// A long chain: a adds 31 browsers, a checkpoint at 32, machines to 63, a checkpoint at 64, machines
	// to 70.
	l := &chainB{root: seedOf("lem corpus long root"), prev: zeros(32), tag: "long"}
	members := []*rosterMember{a}
	l.push(l.at(rEntry{op: "add", devices: []*rosterMember{a}, by: a, signer: a}, a))
	for i := 1; i < 32; i++ {
		m := member(fmt.Sprintf("long %d", i))
		l.push(l.at(rEntry{op: "add", devices: []*rosterMember{m}, by: a, signer: a}, m))
		members = append(members, m)
	}
	l.push(l.at(rEntry{op: "checkpoint", devices: members, by: a, signer: a}, members...))
	for len(l.texts) < 71 {
		if len(l.texts) == 64 {
			l.push(l.at(rEntry{op: "checkpoint", devices: members, by: members[5], signer: members[5]}, members...))
			continue
		}
		n := fmt.Sprintf("long %d", len(l.texts))
		l.push(l.at(rEntry{op: "machine", machine: pin(strings.ReplaceAll(n, " ", "_"), seedOf(n)), by: members[len(l.texts)%32], signer: members[len(l.texts)%32]}))
	}
	f.Chains["long"] = l.texts
	add("long-32-members", "32 browsers", "long", 0, 32, true)
	add("long-64", "64 entries from the first", "long", 0, 64, true)
	add("long-65", "more than 64 entries", "long", 0, 65, false)
	add("long-from-32", "from the checkpoint at 32 to 70", "long", 32, 71, true)
	add("long-from-64", "from the checkpoint at 64", "long", 64, 71, true)
	add("long-from-33", "a chain begins at its first entry or at a checkpoint", "long", 33, 40, false)
	add("long-gap", "an entry missing", "long", 0, 10, false, l.texts[11])
	{
		x := member("long 32")
		at33 := l.upTo(33)
		add("long-33rd", "at most 32 browsers", "long", 0, 33, false, at33.text(at33.at(rEntry{op: "add", devices: []*rosterMember{x}, by: a, signer: a}, x)))
		add("long-33rd-from-checkpoint", "at most 32 browsers, from a checkpoint", "long", 32, 33, false, at33.text(at33.at(rEntry{op: "add", devices: []*rosterMember{x}, by: a, signer: a}, x)))
	}
	at32 := l.upTo(32)
	cp := func(id, note string, e rEntry, boxTo ...*rosterMember) {
		add(id, note, "long", 0, 32, false, at32.text(at32.at(e, boxTo...)))
	}
	cp("checkpoint-misses-one", "a checkpoint names every member", rEntry{op: "checkpoint", devices: members[:31], by: a, signer: a}, members[:31]...)
	swapped := append([]*rosterMember{members[1], members[0]}, members[2:]...)
	cp("checkpoint-order", "in the roster's order", rEntry{op: "checkpoint", devices: swapped, by: a, signer: a}, swapped...)
	cp("checkpoint-box-missing", "and boxes the account key to each", rEntry{op: "checkpoint", devices: members, by: a, signer: a}, members[:31]...)
	cp("checkpoint-skipped", "a checkpoint is not skipped", rEntry{op: "machine", machine: pin("at_32", seedOf("at 32")), by: a, signer: a})
	cp("checkpoint-new-epoch", "a checkpoint keeps the epoch", rEntry{op: "checkpoint", devices: members, epoch: 1, by: a, signer: a}, members...)
	// From a checkpoint, the chain before is not there to judge it by: its signer is taken as a
	// member. Whether a holder may take such a chain is the holder's question, not the verifier's.
	{
		alone := &chainB{root: l.root, prev: seedOf("whatever came before"), tag: "long"}
		alone.texts = make([]string, 32)
		e := alone.at(rEntry{op: "checkpoint", devices: []*rosterMember{d}, by: d, signer: d}, d)
		add("checkpoint-alone", "a checkpoint alone verifies by itself", "long", 0, 0, true, alone.text(e))
		e = alone.at(rEntry{op: "checkpoint", devices: []*rosterMember{a}, by: d, signer: d}, a)
		add("checkpoint-alone-signer-not-listed", "a checkpoint alone is signed by one of the members it lists", "long", 0, 0, false, alone.text(e))
	}
	return f
}
