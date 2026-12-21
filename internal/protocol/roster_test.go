// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/rand"
	"encoding/hex"
	"strings"
	"testing"
)

// d removes n; d holds the longer chain. No machine has seen it yet.
func (d *testDevice) remove(t *testing.T, n *testDevice) RosterEntry {
	t.Helper()
	m, ok := d.head.Member(n.id)
	if !ok {
		t.Fatal("not a member")
	}
	e, err := NewRosterRemove(rand.Reader, d.key, d.head, m, [32]byte{})
	if err != nil {
		t.Fatal(err)
	}
	head, err := ExtendRoster(d.head, []RosterEntry{e})
	if err != nil {
		t.Fatalf("a member's remove: %v", err)
	}
	d.chain, d.head = append(append([]RosterEntry(nil), d.chain...), e), head
	return e
}

func signedAs(t *testing.T, by *testDevice, e RosterEntry) RosterEntry {
	t.Helper()
	e.By = by.id
	m, err := e.Message()
	if err != nil {
		return e
	}
	sig, err := SignP256(rand.Reader, by.key, m)
	if err != nil {
		t.Fatal(err)
	}
	e.Sig = [P256SignatureLen]byte(sig)
	return e
}

func boxKey(t *testing.T) [P256PublicKeyLen]byte {
	t.Helper()
	return newTestKey().member().Box
}

// Entries built here, not parsed: what a holder checks of a remove does not rest on the parser.
func TestRosterRemoveRules(t *testing.T) {
	a, b, c := newTestDevice(), newTestKey(), newTestKey()
	a.add(b)
	a.add(c)
	head := a.head
	mb, _ := head.Member(b.id)
	base := RosterEntry{Root: head.Root, Seq: head.Seq + 1, Prev: head.Hash, Op: RosterRemove,
		Devices: []RosterDevice{mb}, Epoch: head.Epoch + 1,
		Boxes: []RosterBox{{To: a.id, Sealed: []byte{1}}, {To: c.id, Sealed: []byte{1}}}}
	if _, err := ExtendRoster(head, []RosterEntry{signedAs(t, a, base)}); err != nil {
		t.Fatalf("a member removes another: %v", err)
	}
	if _, err := ExtendRoster(head, []RosterEntry{signedAs(t, b, base)}); err != nil {
		t.Fatalf("a member removes itself: %v", err)
	}
	stranger := newTestKey()
	for name, e := range map[string]RosterEntry{
		"by a browser not on the roster": signedAs(t, stranger, base),
		"the epoch unchanged":            signedAs(t, a, func() RosterEntry { e := base; e.Epoch = head.Epoch; return e }()),
		"the epoch two higher":           signedAs(t, a, func() RosterEntry { e := base; e.Epoch = head.Epoch + 2; return e }()),
		"a browser not on the roster": signedAs(t, a, func() RosterEntry {
			e := base
			e.Devices = []RosterDevice{stranger.member()}
			return e
		}()),
		"a member under another box key": signedAs(t, a, func() RosterEntry {
			e := base
			e.Devices = []RosterDevice{{Sig: mb.Sig, Box: boxKey(t)}}
			return e
		}()),
		"a box for the removed browser": signedAs(t, a, func() RosterEntry {
			e := base
			e.Boxes = append(append([]RosterBox(nil), base.Boxes...), RosterBox{To: b.id, Sealed: []byte{1}})
			return e
		}()),
		"another sequence": signedAs(t, a, func() RosterEntry { e := base; e.Seq++; return e }()),
	} {
		if _, err := ExtendRoster(head, []RosterEntry{e}); err == nil {
			t.Errorf("%s: taken", name)
		}
	}

	// Never the last: a browser alone cannot remove itself, so no chain is left with nobody.
	alone := newTestDevice()
	m, _ := alone.head.Member(alone.id)
	e, err := NewRosterRemove(rand.Reader, alone.key, alone.head, m, [32]byte{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ExtendRoster(alone.head, []RosterEntry{e}); err == nil {
		t.Fatal("the last browser was removed")
	}
}

// The new account key goes to every remaining member, and to nobody else.
func TestRosterRemoveBoxesEveryRemainingMember(t *testing.T) {
	a, b, c := newTestDevice(), newTestKey(), newTestKey()
	a.add(b)
	a.add(c)
	mb, _ := a.head.Member(b.id)
	base := RosterEntry{Root: a.head.Root, Seq: a.head.Seq + 1, Prev: a.head.Hash, Op: RosterRemove,
		Devices: []RosterDevice{mb}, Epoch: a.head.Epoch + 1}
	ba, bc := RosterBox{To: a.id, Sealed: []byte{1}}, RosterBox{To: c.id, Sealed: []byte{1}}
	for name, c2 := range map[string]struct {
		boxes []RosterBox
		ok    bool
	}{
		"one for each remaining member":   {[]RosterBox{ba, bc}, true},
		"none":                            {nil, false},
		"a remaining member left out":     {[]RosterBox{bc}, false},
		"one for the removed browser too": {[]RosterBox{ba, bc, {To: b.id, Sealed: []byte{1}}}, false},
		"two for one member":              {[]RosterBox{ba, bc, {To: c.id, Sealed: []byte{2}}}, false},
	} {
		e := base
		e.Boxes = c2.boxes
		_, err := ExtendRoster(a.head, []RosterEntry{signedAs(t, a, e)})
		if (err == nil) != c2.ok {
			t.Errorf("%s: %v", name, err)
		}
	}
	// What the constructor seals opens, for each remaining member, to the new key under the new
	// epoch; the removed browser has no box to open.
	next := [32]byte{42}
	e, err := NewRosterRemove(rand.Reader, a.key, a.head, mb, next)
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range e.Boxes {
		who := map[DeviceID]*testDevice{a.id: a, c.id: c}[x.To]
		if who == nil {
			t.Fatalf("a box for %x", x.To[:4])
		}
		got, err := OpenRosterBox(who.box, x, a.head.Root, e.Epoch)
		if err != nil || got != next {
			t.Fatalf("the box for %x: %v", x.To[:4], err)
		}
		if _, err := OpenRosterBox(who.box, x, a.head.Root, a.head.Epoch); err == nil {
			t.Fatal("a box opened under the old epoch")
		}
	}
}

// A removed browser holds its key still: it can sign, and nothing it signs is an entry.
func TestRemovedBrowserCannotComeBack(t *testing.T) {
	a, b := newTestDevice(), newTestKey()
	a.add(b)
	a.remove(t, b)
	head := a.head
	self := signedAs(t, b, RosterEntry{Root: head.Root, Seq: head.Seq + 1, Prev: head.Hash, Op: RosterAdd,
		Devices: []RosterDevice{b.member()}, Epoch: head.Epoch})
	other := signedAs(t, b, RosterEntry{Root: head.Root, Seq: head.Seq + 1, Prev: head.Hash, Op: RosterAdd,
		Devices: []RosterDevice{newTestKey().member()}, Epoch: head.Epoch})
	ma, _ := head.Member(a.id)
	remover := signedAs(t, b, RosterEntry{Root: head.Root, Seq: head.Seq + 1, Prev: head.Hash, Op: RosterRemove,
		Devices: []RosterDevice{ma}, Epoch: head.Epoch + 1})
	for name, e := range map[string]RosterEntry{"adds itself": self, "adds another": other, "removes the remover": remover} {
		if _, err := ExtendRoster(head, []RosterEntry{e}); err == nil {
			t.Errorf("the removed browser %s: taken", name)
		}
	}
}

// Two members remove each other at once. Each chain alone is valid and keeps a member; a holder
// takes one, and the other, at the same sequence, is a fork: never an account with no browser.
func TestRemoveRaceLeavesABrowser(t *testing.T) {
	fx := newFixture(t)
	a := fx.h.dev
	b := newTestKey()
	a.add(b)
	a.pin(a.chain)
	ma, _ := a.head.Member(a.id)
	mb, _ := a.head.Member(b.id)
	byA, err := NewRosterRemove(rand.Reader, a.key, a.head, mb, [32]byte{})
	if err != nil {
		t.Fatal(err)
	}
	byB, err := NewRosterRemove(rand.Reader, b.key, a.head, ma, [32]byte{})
	if err != nil {
		t.Fatal(err)
	}
	ha, errA := ExtendRoster(a.head, []RosterEntry{byA})
	hb, errB := ExtendRoster(a.head, []RosterEntry{byB})
	if errA != nil || errB != nil || len(ha.Members) != 1 || len(hb.Members) != 1 {
		t.Fatalf("each removal alone: %v %v", errA, errB)
	}
	// Neither chain goes on to remove the last: the member left on each cannot remove itself.
	for _, c := range []struct {
		head RosterHead
		who  *testDevice
	}{{ha, a}, {hb, b}} {
		m, _ := c.head.Member(c.who.id)
		e, err := NewRosterRemove(rand.Reader, c.who.key, c.head, m, [32]byte{})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := ExtendRoster(c.head, []RosterEntry{e}); err == nil {
			t.Fatal("a chain lost its last browser")
		}
	}
	// The machine takes a's removal from a's proof; b's, at the same sequence, admits nobody.
	l := fx.connect(t)
	ev := a.sign(l.DeviceProof(a.id, ha))
	ev.Roster = []RosterEntry{byA}
	if err := l.AcceptAnswer(fx.sdpB, ev); err != nil {
		t.Fatal(err)
	}
	l = fx.reconnect(t)
	ev = b.sign(l.DeviceProof(b.id, hb))
	ev.Roster = []RosterEntry{byB}
	if err := l.AcceptAnswer(fx.sdpB, ev); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("the other branch's removal: %v", reasonOf(err))
	}
	if h, _ := a.RosterHead(); h.Hash != ha.Hash || len(h.Members) != 1 {
		t.Fatal("the machine left the first removal it took")
	}
}

// The machine learns of a removal from the next current browser's proof, or with a connection
// request (Offered); from then on the removed browser is nobody there, under any head.
func TestRemovedBrowserIsRefused(t *testing.T) {
	setup := func(t *testing.T) (*fixture, *testDevice, *testDevice, RosterHead, RosterEntry) {
		fx := newFixture(t)
		a, b := fx.h.dev, newTestKey()
		a.add(b)
		a.pin(a.chain)
		before := a.head
		return fx, a, b, before, a.remove(t, b)
	}
	t.Run("until the machine learns of it the browser is admitted", func(t *testing.T) {
		fx, _, b, before, _ := setup(t)
		l := fx.connect(t)
		if err := l.AcceptAnswer(fx.sdpB, b.sign(l.DeviceProof(b.id, before))); err != nil {
			t.Fatalf("not yet removed here: %v", err)
		}
	})
	t.Run("from a current browser's proof", func(t *testing.T) {
		fx, a, b, before, rm := setup(t)
		l := fx.connect(t)
		ev := a.sign(l.DeviceProof(a.id, a.head))
		ev.Roster = []RosterEntry{rm}
		if err := l.AcceptAnswer(fx.sdpB, ev); err != nil {
			t.Fatal(err)
		}
		l = fx.reconnect(t)
		if err := l.AcceptAnswer(fx.sdpB, b.sign(l.DeviceProof(b.id, before))); reasonOf(err) != string(ReasonDevice) {
			t.Fatalf("the removed browser under the head it held: %v", reasonOf(err))
		}
	})
	t.Run("from the roster the control plane sends", func(t *testing.T) {
		fx, a, b, before, _ := setup(t)
		next, ok := RosterAfter(a.chain, before.Seq)
		h, err := ExtendRoster(before, next)
		if !ok || err != nil || !a.AdvanceRoster(h, next) {
			t.Fatal("the stored roster was not taken")
		}
		l := fx.connect(t)
		if err := l.AcceptAnswer(fx.sdpB, b.sign(l.DeviceProof(b.id, before))); reasonOf(err) != string(ReasonDevice) {
			t.Fatalf("the removed browser: %v", reasonOf(err))
		}
	})
	t.Run("an older roster sent again changes nothing", func(t *testing.T) {
		fx, a, b, before, rm := setup(t)
		l := fx.connect(t)
		ev := a.sign(l.DeviceProof(a.id, a.head))
		ev.Roster = []RosterEntry{rm}
		if err := l.AcceptAnswer(fx.sdpB, ev); err != nil {
			t.Fatal(err)
		}
		if _, ok := RosterAfter(a.chain[:len(a.chain)-1], a.head.Seq); ok {
			t.Fatal("an older chain has entries past the head")
		}
		// Re-pinning the old head is lem approve's alone; nothing on the wire can.
		if a.AdvanceRoster(before, nil) {
			t.Fatal("the machine went back")
		}
		l = fx.reconnect(t)
		if err := l.AcceptAnswer(fx.sdpB, b.sign(l.DeviceProof(b.id, before))); reasonOf(err) != string(ReasonDevice) {
			t.Fatalf("the removed browser on a replayed head: %v", reasonOf(err))
		}
	})
	t.Run("its open connection ends", func(t *testing.T) {
		fx, a, b, before, rm := setup(t)
		lb := fx.connect(t)
		if err := lb.AcceptAnswer(fx.sdpB, b.sign(lb.DeviceProof(b.id, before))); err != nil {
			t.Fatal(err)
		}
		if err := lb.CheckPeerCertificate(testBrowserCert); err != nil {
			t.Fatal(err)
		}
		if _, ok := lb.Grant(); !ok {
			t.Fatal("not established")
		}
		la := fx.reconnect(t)
		ev := a.sign(la.DeviceProof(a.id, a.head))
		ev.Roster = []RosterEntry{rm}
		if err := la.AcceptAnswer(fx.sdpB, ev); err != nil {
			t.Fatal(err)
		}
		if _, ok := lb.Grant(); ok || !isClosed(lb.Done()) || !lb.EndedForDevice() {
			t.Fatal("the removed browser's connection outlived its removal")
		}
	})
	// Added again later by a member: what it signed before the removal, a tab's delegation
	// included, stays dead. Only what it signs under a head after its return counts.
	t.Run("added again revives nothing", func(t *testing.T) {
		fx, a, b, before, _ := setup(t)
		a.add(b)
		a.pin(a.chain)
		l := fx.connect(t)
		if err := l.AcceptAnswer(fx.sdpB, b.sign(l.DeviceProof(b.id, before))); reasonOf(err) != string(ReasonDevice) {
			t.Fatalf("a proof from before the removal: %v", reasonOf(err))
		}
		l = fx.reconnect(t)
		if err := l.AcceptAnswer(fx.sdpB, b.sign(l.DeviceProof(b.id, a.head))); err != nil {
			t.Fatalf("a proof under the head that added it again: %v", err)
		}
	})
}

// One rule judges a restart's proof as it judges a first one: the browser is on the machine's
// roster now and was not removed after the head it signed under. A member, or a member's tab
// whose delegation names the head it was given, restarts across an unrelated roster change; a
// removed browser and its tabs are refused under any head they held.
type restartWorld struct {
	fx   *fixture
	l    *ConnectionLease
	a, b *testDevice
	old  RosterHead
}

// b's proof for the connection under the head b was given: its own, or tab's under b's delegation.
func (w *restartWorld) prove(t *testing.T, tab *testDevice) DeviceEvidence {
	t.Helper()
	p := w.l.DeviceProof(w.b.id, w.old)
	if tab == nil {
		return w.b.sign(p)
	}
	ev := tab.sign(p)
	ev.Device = w.b.id
	ev.Delegation = delegate(t, w.b, tab, delegationFor(p))
	return ev
}

func TestRestartIsJudgedByMembership(t *testing.T) {
	type world = restartWorld
	// b, a member, holds an established connection proven under old; tab says whether by a tab.
	mk := func(t *testing.T, tab *testDevice) *world {
		fx := newFixture(t)
		a := fx.h.dev
		b := newTestKey()
		a.add(b)
		a.pin(a.chain)
		w := &world{fx: fx, l: fx.connect(t), a: a, b: b, old: a.head}
		if err := w.l.AcceptAnswer(fx.sdpB, w.prove(t, tab)); err != nil {
			t.Fatal(err)
		}
		if err := w.l.CheckPeerCertificate(testBrowserCert); err != nil {
			t.Fatal(err)
		}
		return w
	}
	cases := []struct {
		name    string
		tab     bool
		change  func(t *testing.T, w *world)
		refused bool
	}{
		{"a member after a browser was added", false, func(t *testing.T, w *world) { w.a.add(newTestKey()) }, false},
		{"a member's tab after a browser was added", true, func(t *testing.T, w *world) { w.a.add(newTestKey()) }, false},
		{"a member after another was removed", false, func(t *testing.T, w *world) {
			c := newTestKey()
			w.a.add(c)
			w.a.remove(t, c)
		}, false},
		{"a removed browser", false, func(t *testing.T, w *world) { w.a.remove(t, w.b) }, true},
		{"a removed browser's tab", true, func(t *testing.T, w *world) { w.a.remove(t, w.b) }, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var tab *testDevice
			if c.tab {
				tab = newTestKey()
			}
			w := mk(t, tab)
			c.change(t, w)
			if !w.a.AdvanceRoster(w.a.head, w.a.chain[w.old.Seq+1:]) {
				t.Fatal("the machine did not advance")
			}
			if err := w.l.BeginRestart(); err != nil {
				if c.refused {
					// The advance already ended it: nothing left to restart.
					return
				}
				t.Fatal(err)
			}
			err := w.l.AcceptRestartAnswer(w.fx.sdpB, w.prove(t, tab))
			if c.refused && reasonOf(err) != string(ReasonDevice) {
				t.Fatalf("taken: %v", err)
			}
			if !c.refused && err != nil {
				t.Fatalf("refused: %v", err)
			}
		})
	}
}

// Every 32nd entry is a checkpoint and no other; a chain may begin at one, and a holder keeps at
// most 64 entries while still finding a head up to 32 behind.
func TestRosterCheckpoints(t *testing.T) {
	a := newTestDevice()
	for a.head.Seq < RosterCheckpointEvery-1 {
		e, err := NewRosterMachine(rand.Reader, a.key, a.head, RosterMachinePin{ID: "m_test", Key: [32]byte{1}, KeyVersion: a.head.Seq + 1})
		if err != nil {
			t.Fatal(err)
		}
		if a.head, err = ExtendRoster(a.head, []RosterEntry{e}); err != nil {
			t.Fatal(err)
		}
		a.chain = append(a.chain, e)
	}
	// At 32: anything but a checkpoint is refused.
	add, err := NewRosterAdd(rand.Reader, a.key, a.head, newTestKey().member(), a.a)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ExtendRoster(a.head, []RosterEntry{add}); err == nil {
		t.Fatal("an add where a checkpoint belongs")
	}
	cp, err := NewRosterCheckpoint(rand.Reader, a.key, a.head, a.a)
	if err != nil {
		t.Fatal(err)
	}
	wrongSet := cp
	wrongSet.Devices = append(append([]RosterDevice(nil), cp.Devices...), newTestKey().member())
	for name, e := range map[string]RosterEntry{
		"another member set": signedAs(t, a, wrongSet),
		"another epoch":      signedAs(t, a, func() RosterEntry { e := cp; e.Epoch++; return e }()),
	} {
		if _, err := ExtendRoster(a.head, []RosterEntry{e}); err == nil {
			t.Errorf("%s: taken", name)
		}
	}
	if a.head, err = ExtendRoster(a.head, []RosterEntry{cp}); err != nil {
		t.Fatalf("the checkpoint: %v", err)
	}
	a.chain = append(a.chain, cp)
	// A checkpoint anywhere else is refused.
	early, err := NewRosterCheckpoint(rand.Reader, a.key, a.head, a.a)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ExtendRoster(a.head, []RosterEntry{early}); err == nil {
		t.Fatal("a checkpoint at 33")
	}
	// The chain from the checkpoint verifies on its own, to the same head.
	if h, err := VerifyRoster(a.chain[RosterCheckpointEvery:]); err != nil || h.Hash != a.head.Hash {
		t.Fatalf("from the checkpoint: %v", err)
	}
	// Grown to 64 entries past it, the holder keeps from the checkpoint; at 65 still from it, as
	// a holder 32 behind must find its head.
	var p PinnedRoster
	if err := p.Pin(a.chain); err != nil {
		t.Fatal(err)
	}
	for a.head.Seq < 2*RosterCheckpointEvery+1 {
		var e RosterEntry
		if (a.head.Seq+1)%RosterCheckpointEvery == 0 {
			e, err = NewRosterCheckpoint(rand.Reader, a.key, a.head, a.a)
		} else {
			e, err = NewRosterMachine(rand.Reader, a.key, a.head, RosterMachinePin{ID: "m_test", Key: [32]byte{1}, KeyVersion: a.head.Seq + 1})
		}
		if err != nil {
			t.Fatal(err)
		}
		next, err := ExtendRoster(a.head, []RosterEntry{e})
		if err != nil || !p.AdvanceRoster(next, []RosterEntry{e}) {
			t.Fatalf("seq %d: %v", e.Seq, err)
		}
		a.head = next
	}
	kept := p.Entries()
	if len(kept) > MaxRosterChain || kept[0].Seq != RosterCheckpointEvery {
		t.Fatalf("kept %d entries from %d", len(kept), kept[0].Seq)
	}
	if _, ok := p.RosterHashAt(a.head.Seq - RosterCheckpointEvery); !ok {
		t.Fatal("a head 32 behind is not found")
	}
	if _, ok := p.RosterHashAt(1); ok {
		t.Fatal("a dropped head is still found")
	}
}

func TestRosterMachineEntry(t *testing.T) {
	a := newTestDevice()
	pin := RosterMachinePin{ID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9MD", Key: [32]byte{3}, KeyVersion: 1}
	e, err := NewRosterMachine(rand.Reader, a.key, a.head, pin)
	if err != nil {
		t.Fatal(err)
	}
	h, err := ExtendRoster(a.head, []RosterEntry{e})
	if err != nil || len(h.Members) != 1 || h.Epoch != a.head.Epoch {
		t.Fatalf("a member's machine: %v", err)
	}
	raw, err := e.MarshalJSON()
	if err != nil {
		t.Fatal(err)
	}
	back, err := ParseRosterEntry(raw)
	if err != nil || mustHash(t, back) != mustHash(t, e) {
		t.Fatalf("round trip: %v", err)
	}
	stranger := newTestKey()
	for name, x := range map[string]RosterEntry{
		"by a stranger":  signedAs(t, stranger, e),
		"no key version": signedAs(t, a, func() RosterEntry { p := pin; p.KeyVersion = 0; x := e; x.Machine = &p; return x }()),
		"a box with it":  signedAs(t, a, func() RosterEntry { x := e; x.Boxes = []RosterBox{{To: a.id, Sealed: []byte{1}}}; return x }()),
		"another epoch":  signedAs(t, a, func() RosterEntry { x := e; x.Epoch++; return x }()),
		"a browser on it": signedAs(t, a, func() RosterEntry {
			x := e
			x.Devices = []RosterDevice{{Sig: [P256PublicKeyLen]byte(stranger.pub)}}
			return x
		}()),
	} {
		if _, err := ExtendRoster(a.head, []RosterEntry{x}); err == nil {
			t.Errorf("%s: taken", name)
		}
	}
	// A note is the signer's: the relay can neither drop one nor put one on.
	noted := signedAs(t, a, func() RosterEntry { x := e; x.Note = []byte("sealed"); return x }())
	if _, err := ExtendRoster(a.head, []RosterEntry{noted}); err != nil {
		t.Fatalf("with a note: %v", err)
	}
	dropped := noted
	dropped.Note = nil
	added := e
	added.Note = []byte("sealed")
	for name, x := range map[string]RosterEntry{"note dropped": dropped, "note put on": added} {
		if _, err := ExtendRoster(a.head, []RosterEntry{x}); err == nil {
			t.Errorf("%s: taken", name)
		}
	}
}

// The roster vectors, as the dashboard reads them too: every message byte for byte, every entry
// taken in order, and every refused entry refused where it stands.
func TestRosterV1Vectors(t *testing.T) {
	var f struct {
		Chain []struct {
			Entry   string   `json:"entry_json"`
			Message string   `json:"message_hex"`
			Hash    string   `json:"hash_hex"`
			Members []string `json:"members_after"`
			Epoch   uint32   `json:"epoch_after"`
		} `json:"chain"`
		Refused []struct {
			ID    string `json:"id"`
			After int    `json:"after"`
			Entry string `json:"entry_json"`
		} `json:"refused"`
	}
	readVectorFile(t, "roster-v1-vectors.json", &f)
	var heads []RosterHead
	var head RosterHead
	for i, c := range f.Chain {
		e, err := ParseRosterEntry([]byte(c.Entry))
		if err != nil {
			t.Fatalf("entry %d: %v", i, err)
		}
		m, err := e.Message()
		if err != nil || hex.EncodeToString(m) != c.Message {
			t.Fatalf("entry %d: message %x", i, m)
		}
		if h := mustHash(t, e); hex.EncodeToString(h[:]) != c.Hash {
			t.Fatalf("entry %d: hash", i)
		}
		if i == 0 {
			head, err = VerifyGenesis(e)
		} else {
			head, err = ExtendRoster(head, []RosterEntry{e})
		}
		if err != nil {
			t.Fatalf("entry %d: %v", i, err)
		}
		var got []string
		for _, m := range head.Members {
			id := m.ID()
			got = append(got, hex.EncodeToString(id[:]))
		}
		if strings.Join(got, ",") != strings.Join(c.Members, ",") || head.Epoch != c.Epoch {
			t.Fatalf("entry %d: members %v epoch %d", i, got, head.Epoch)
		}
		if back, err := e.MarshalJSON(); err != nil || string(back) != c.Entry {
			t.Fatalf("entry %d: written back as %s", i, back)
		}
		heads = append(heads, head)
	}
	for _, r := range f.Refused {
		e, err := ParseRosterEntry([]byte(r.Entry))
		if err != nil {
			continue
		}
		if _, err := ExtendRoster(heads[r.After-1], []RosterEntry{e}); err == nil {
			t.Errorf("%s: taken", r.ID)
		}
	}
}

// The corpus the dashboard runs too: both sides take and refuse exactly the same chains.
func TestRosterCorpus(t *testing.T) {
	var f struct {
		Chains map[string][]string `json:"chains"`
		Cases  []struct {
			ID    string   `json:"id"`
			Chain string   `json:"chain"`
			From  int      `json:"from"`
			To    int      `json:"to"`
			Extra []string `json:"extra"`
			OK    bool     `json:"ok"`
		} `json:"cases"`
	}
	readVectorFile(t, "roster-corpus-v1.json", &f)
	if len(f.Cases) < 80 {
		t.Fatalf("%d cases", len(f.Cases))
	}
	for _, c := range f.Cases {
		texts := append(append([]string(nil), f.Chains[c.Chain][c.From:c.To]...), c.Extra...)
		var err error
		var es []RosterEntry
		for _, x := range texts {
			e, perr := ParseRosterEntry([]byte(x))
			if perr != nil {
				err = perr
				break
			}
			es = append(es, e)
		}
		if err == nil {
			_, err = VerifyRoster(es)
		}
		if (err == nil) != c.OK {
			t.Errorf("%s: taken %v, want %v (%v)", c.ID, err == nil, c.OK, err)
		}
	}
}

// d's chain grown by n entries, a checkpoint at every 32nd sequence and a machine pin between.
func (d *testDevice) grow(t *testing.T, n int) {
	t.Helper()
	for i := 0; i < n; i++ {
		var e RosterEntry
		var err error
		if (d.head.Seq+1)%RosterCheckpointEvery == 0 {
			e, err = NewRosterCheckpoint(rand.Reader, d.key, d.head, d.a)
		} else {
			e, err = NewRosterMachine(rand.Reader, d.key, d.head, RosterMachinePin{ID: "m_grow", Key: [32]byte{1}, KeyVersion: d.head.Seq + 1})
		}
		if err != nil {
			t.Fatal(err)
		}
		if d.head, err = ExtendRoster(d.head, []RosterEntry{e}); err != nil {
			t.Fatal(err)
		}
		d.chain = append(d.chain, e)
	}
}

// Past the chain's window (70 entries on, the head a member's tab was given is no longer kept),
// a member without a break is still a member under it: its open connection and its tabs live on,
// a restart is taken, and a new connection under the tab's delegation too. A browser removed and
// added again within those entries gets nothing under its old head.
func TestMembershipOutlivesTheWindow(t *testing.T) {
	fx := newFixture(t)
	a := fx.h.dev
	b, c := newTestKey(), newTestKey()
	a.add(b)
	a.add(c)
	a.pin(a.chain)
	old := a.head
	w := &restartWorld{fx: fx, l: fx.connect(t), a: a, b: b, old: old}
	tab := newTestKey()
	if err := w.l.AcceptAnswer(fx.sdpB, w.prove(t, tab)); err != nil {
		t.Fatal(err)
	}
	if err := w.l.CheckPeerCertificate(testBrowserCert); err != nil {
		t.Fatal(err)
	}
	a.remove(t, c)
	a.add(c)
	a.grow(t, 70)
	for s := old.Seq + 1; s <= a.head.Seq; s++ {
		if !a.AdvanceRoster(func() RosterHead { h, _ := VerifyRoster(TrimRoster(a.chain[:s+1])); return h }(), a.chain[s:s+1]) {
			t.Fatalf("the machine did not advance at %d", s)
		}
	}
	if _, ok := a.RosterHashAt(old.Seq); ok {
		t.Fatal("the old head is still kept: the test proves nothing")
	}
	if _, ok := w.l.Grant(); !ok {
		t.Fatal("a member's tab lost its connection as the chain grew")
	}
	if err := w.l.BeginRestart(); err != nil {
		t.Fatal(err)
	}
	if err := w.l.AcceptRestartAnswer(fx.sdpB, w.prove(t, tab)); err != nil {
		t.Fatalf("a member's tab's restart: %v", err)
	}
	w.l = fx.reconnect(t)
	if err := w.l.AcceptAnswer(fx.sdpB, w.prove(t, tab)); err != nil {
		t.Fatalf("a member's tab's new connection under its delegation: %v", err)
	}
	l := fx.reconnect(t)
	if err := l.AcceptAnswer(fx.sdpB, c.sign(l.DeviceProof(c.id, old))); reasonOf(err) != string(ReasonDevice) {
		t.Fatalf("a browser removed and added again, under its old head: %v", reasonOf(err))
	}
}

// M_ack as the dashboard builds it too: byte for byte, and the signature verifies only over its
// own root and count of replacements.
func TestRosterAckVector(t *testing.T) {
	var f struct {
		Root string `json:"root_hex"`
		Ack  struct {
			MachineID string `json:"machine_id"`
			KV        uint32 `json:"kv"`
			PN        uint32 `json:"pn"`
			Seq       uint32 `json:"rs"`
			Hash      string `json:"rh_hex"`
			Pub       string `json:"machine_pub_hex"`
			Message   string `json:"message_hex"`
			Sig       string `json:"sig_hex"`
		} `json:"ack"`
	}
	readVectorFile(t, "roster-v1-vectors.json", &f)
	a := f.Ack
	head := RosterHead{Root: [32]byte(unhex(t, f.Root)), Seq: a.Seq, Hash: [32]byte(unhex(t, a.Hash))}
	m, err := RosterAckMessage(a.MachineID, a.KV, a.PN, head)
	if err != nil || hex.EncodeToString(m) != a.Message {
		t.Fatalf("M_ack %x, want %s (%v)", m, a.Message, err)
	}
	pub, sig := unhex(t, a.Pub), unhex(t, a.Sig)
	if !VerifyRosterAck(pub, a.MachineID, a.KV, a.PN, head, sig) {
		t.Fatal("the vector's ack does not verify")
	}
	other := head
	other.Root[0] ^= 1
	if VerifyRosterAck(pub, a.MachineID, a.KV, a.PN, other, sig) || VerifyRosterAck(pub, a.MachineID, a.KV, a.PN-1, head, sig) {
		t.Fatal("the ack verifies under another root or count")
	}
}
