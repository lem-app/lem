// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"net/http"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// rosterWorldOf is a copyWorld whose control plane takes the version that no release offers.
func rosterWorldOf(t *testing.T, opts ...func(*cptest.Setup)) *copyWorld {
	t.Helper()
	w := copyWorldOf(t, opts...)
	w.h.Core.Hub.SpeakMachines()
	return w
}

func (w *copyWorld) rosterMachine(b *cptest.Browser) *copyMachine {
	w.t.Helper()
	return w.machineAt(b, wire.VersionMachines)
}

func listOf(ids ...string) (out []lock.RosterMachine) {
	for _, id := range ids {
		out = append(out, lock.RosterMachine{ID: id, KeyVersion: 1, KeyAlg: protocol.KeyAlgEd25519, KeyID: protocol.KeyID{1}})
	}
	return out
}

func placeOf(t *testing.T, s lock.Signed) *wire.RosterPlace {
	t.Helper()
	if s.Statement == nil {
		return &wire.RosterPlace{}
	}
	r, err := lock.DecodeRoster(s.Statement)
	if err != nil {
		t.Fatal(err)
	}
	h, err := r.Head()
	if err != nil {
		t.Fatal(err)
	}
	return &wire.RosterPlace{Seq: r.Seq, Head: b64(h[:])}
}

// goesBy is where the machine stands, and by which roster.
func (m *copyMachine) goesBy(l *locktest.Lock, seq int, s lock.Signed) {
	m.w.t.Helper()
	head := headAt(m.w.t, l, seq)
	m.ctl.Send(&wire.LockPlace{Envelope: cptest.Env(), State: wire.LockOn, LockID: b64(l.ID[:]), Head: b64(head[:]), Seq: seq, Roster: placeOf(m.w.t, s)})
}

func (m *copyMachine) hasNoLock() {
	m.ctl.Send(&wire.LockPlace{Envelope: cptest.Env(), State: wire.LockNone, Roster: &wire.RosterPlace{}})
}

func (m *copyMachine) isAskedForRoster(l *locktest.Lock, copyHas lock.Signed) {
	m.w.t.Helper()
	got := cptest.Expect[wire.LockAsk](m.w.t, m.ctl, wait)
	head := l.Head()
	want := &wire.LockAsk{Envelope: got.Envelope, LockID: b64(l.ID[:]), Seq: 1 + len(l.Changes), Head: b64(head[:]), Roster: placeOf(m.w.t, copyHas)}
	if !reflect.DeepEqual(got, want) {
		m.w.t.Fatalf("asked for %+v beside %+v, want %+v beside %+v", got, got.Roster, want, want.Roster)
	}
}

func (m *copyMachine) isGivenRoster(s lock.Signed) {
	m.w.t.Helper()
	if got := cptest.Expect[wire.LockRoster](m.w.t, m.ctl, wait); got.Roster != locktest.Text(s) {
		m.w.t.Fatal("given another roster")
	}
}

func (m *copyMachine) handsRoster(s lock.Signed) {
	m.ctl.Send(&wire.LockRoster{Envelope: cptest.Env(), Roster: locktest.Text(s)})
}

// heard returns once the control plane has handled all that the machine sent: with what it sent meanwhile.
func (m *copyMachine) heard() (got []string) {
	m.w.t.Helper()
	m.w.seq++
	m.ctl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: m.StateID, Seq: m.w.seq, Resources: []wire.InventoryItem{},
		Grants: []wire.ShareItem{}, AttachedBy: []wire.Attachment{}})
	for {
		switch v := m.ctl.Recv(wait).(type) {
		case *wire.InventoryAck:
			return got
		case nil:
			m.w.t.Fatal("the machine's report was not answered")
		case *wire.AgentView, *wire.LeaseExtend, *wire.PolicyRevoke:
		default:
			got = append(got, fmt.Sprintf("%T", v))
		}
	}
}

func (m *copyMachine) hearsNothing(what string) {
	m.w.t.Helper()
	if got := m.heard(); len(got) != 0 {
		m.w.t.Fatalf("%s: sent %v", what, got)
	}
}

func (w *copyWorld) keptRosters() (out []string) {
	w.t.Helper()
	rows, err := w.h.Core.DB.SQL().Query(`SELECT signed FROM lock_rosters ORDER BY owner_user_id, lock_id`)
	if err != nil {
		w.t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var b []byte
		if err := rows.Scan(&b); err != nil {
			w.t.Fatal(err)
		}
		out = append(out, b64(b))
	}
	if err := rows.Err(); err != nil {
		w.t.Fatal(err)
	}
	return out
}

func (w *copyWorld) keepsRoster(what string, s ...lock.Signed) {
	w.t.Helper()
	var want []string
	for _, x := range s {
		want = append(want, locktest.Text(x))
	}
	if got := w.keptRosters(); !slices.Equal(got, want) {
		w.t.Fatalf("%s: %d rosters kept, want %d", what, len(got), len(want))
	}
}

// spreads has m take s and hand it over.
func (m *copyMachine) spreads(l *locktest.Lock, before, s lock.Signed) {
	m.w.t.Helper()
	m.goesBy(l, 1+len(l.Changes), s)
	m.isAskedForRoster(l, before)
	m.handsRoster(s)
	m.hearsNothing("after its own roster")
	m.w.keepsRoster("handed over", s)
}

// joins puts the machine at the newest state of l, with no roster.
func (m *copyMachine) joins(l *locktest.Lock) {
	m.w.t.Helper()
	n := 1 + len(l.Changes)
	kept := len(m.w.kept(l))
	m.goesBy(l, n, lock.Signed{})
	if kept < n {
		m.isAsked(l, kept)
		m.hands(l, kept, n)
	}
	m.hearsNothing("where the copy is")
}

// A machine that was off is told of a removal by the control plane, before anything can be arranged with it.
func TestAMachineIsGivenTheRosterBeforeItIsOnline(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	a := w.rosterMachine(w.alice)
	a.joins(w.lock)
	one := w.lock.Roster(w.key, 1, listOf("m_a", "m_b")...)
	a.spreads(w.lock, lock.Signed{}, one)
	w.lock.Change(w.key, locktest.Remove(1))
	a.joins(w.lock)
	two := w.lock.Roster(w.key, 1, listOf("m_a")...)
	a.spreads(w.lock, lock.Signed{}, two)

	behind := w.rosterMachine(w.alice)
	behind.goesBy(w.lock, 1, one)
	var got []string
	for !slices.Contains(got, "*wire.AgentView") {
		v := behind.ctl.Recv(wait)
		if v == nil {
			t.Fatalf("never online, after %v", got)
		}
		got = append(got, fmt.Sprintf("%T", v))
		if m, ok := v.(*wire.LockRoster); ok && m.Roster != locktest.Text(two) {
			t.Fatal("given another roster than the newest")
		}
	}
	if want := []string{"*wire.LockChanges", "*wire.LockRoster", "*wire.AgentView"}; !slices.Equal(got, want) {
		t.Fatalf("sent %v, want %v", got, want)
	}
}

func TestARosterIsPassedOnToTheOwnersMachinesOfThatLock(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	a, b, other, bobs := w.rosterMachine(w.alice), w.rosterMachine(w.alice), w.rosterMachine(w.alice), w.rosterMachine(w.bob)
	a.joins(w.lock)
	b.joins(w.lock)
	other.joins(w.newLock(w.aliceID))
	bobs.joins(w.newLock(w.bobID))
	one := w.lock.Roster(w.key, 1, listOf("m_a")...)
	a.spreads(w.lock, lock.Signed{}, one)
	b.isGivenRoster(one)
	other.hearsNothing("a machine on another lock")
	bobs.hearsNothing("another account's")

	// One that could not take it says the same again, and is not sent it again on this connection.
	b.goesBy(w.lock, 1, lock.Signed{})
	b.hearsNothing("saying the same")
	b.connect()
	b.goesBy(w.lock, 1, lock.Signed{})
	b.isGivenRoster(one)
	b.goesBy(w.lock, 1, one)
	b.hearsNothing("with the same one")
}

// The machine had it before the Change that began its epoch, and refused it. It says so by having none after.
func TestTheHostSendsARosterAgainAfterItsChange(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	a, b := w.rosterMachine(w.alice), w.rosterMachine(w.alice)
	a.joins(w.lock)
	b.joins(w.lock)
	w.lock.Change(w.key, locktest.NewEpoch)
	a.joins(w.lock)
	b.isGiven(w.lock, 1, 2)
	one := w.lock.Roster(w.key, 1, listOf("m_a")...)
	a.spreads(w.lock, lock.Signed{}, one)
	b.isGivenRoster(one)
	b.goesBy(w.lock, 2, lock.Signed{})
	b.isGivenRoster(one)
	b.goesBy(w.lock, 2, one)
	b.hearsNothing("once it has it")
}

// A machine of the old epoch may hold a higher number than the new one's.
func TestAnOldEpochsNumberHoldsNoRosterBack(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	last := w.lock.Roster(w.other, 1<<32-1, listOf("m_a")...)
	w.lock.Change(w.key, locktest.Remove(1))
	a, b := w.rosterMachine(w.alice), w.rosterMachine(w.alice)
	a.joins(w.lock)
	one := w.lock.Roster(w.key, 1, listOf("m_a")...)
	a.spreads(w.lock, lock.Signed{}, one)
	b.goesBy(w.lock, 1, last)
	b.isGiven(w.lock, 1, 2)
	b.isGivenRoster(one)
	b.hearsNothing("and is not asked for the old one")
	w.keepsRoster("after it", one)
}

func TestOfTwoRostersWithOneNumberTheFirstIsKept(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	a, b := w.rosterMachine(w.alice), w.rosterMachine(w.alice)
	a.joins(w.lock)
	mine, theirs := w.lock.Roster(w.key, 1, listOf("m_a")...), w.lock.Roster(w.other, 1, listOf("m_b")...)
	a.spreads(w.lock, lock.Signed{}, mine)
	b.goesBy(w.lock, 1, theirs)
	b.hearsNothing("with another of the same number")
	b.handsRoster(theirs)
	b.hearsNothing("handing it over unasked")
	a.hearsNothing("the other machine")
	w.keepsRoster("after both", mine)
}

func TestTheHostKeepsNoRosterThatNoOwnerSigned(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	a, b, bobs := w.rosterMachine(w.alice), w.rosterMachine(w.alice), w.rosterMachine(w.bob)
	a.joins(w.lock)
	b.joins(w.lock)
	good := w.lock.Roster(w.key, 1, listOf("m_a")...)
	forged := w.lock.Roster(w.key.Impostor(), 1, listOf("m_x")...)
	a.goesBy(w.lock, 1, forged)
	a.isAskedForRoster(w.lock, lock.Signed{})
	a.handsRoster(forged)
	a.hearsNothing("a forged one, and it is not asked twice")
	bobs.goesBy(w.lock, 1, good)
	bobs.isAsked(w.lock, 0)
	bobs.handsRoster(good)
	bobs.hearsNothing("another account's machine with the owner's own")
	other := w.newLock(w.aliceID)
	a.handsRoster(other.Roster(w.key, 1, listOf("m_x")...))
	a.hearsNothing("another lock's")
	b.hearsNothing("the owner's other machine")
	w.keepsRoster("from none of them")

	for name, sig := range map[string]*cptest.Socket{"the owner's browser": w.alice.Signal(), "a guest's": w.bob.Signal()} {
		sig.SendRaw([]byte(`{"type":"lock.roster","v":1,"id":"` + cptest.Env().ID + `","roster":"` + locktest.Text(good) + `"}`))
		if code := sig.CloseCode(wait); code != wire.SignalingProtocol {
			t.Errorf("%s hands one over: closed %d", name, code)
		}
	}
	w.keepsRoster("nor from a browser")
}

func TestRostersAreLimitedAsPartsOfALock(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	a := w.rosterMachine(w.alice)
	a.joins(w.lock)
	junk := w.lock.Roster(w.key.Impostor(), 1, listOf("m_x")...)
	// The part that joins handed over was the first.
	for range live.LockPartsPerMachine - 1 {
		a.handsRoster(junk)
		a.hearsNothing("a forged one")
	}
	one := w.lock.Roster(w.key, 1, listOf("m_a")...)
	a.goesBy(w.lock, 1, one)
	a.isAskedForRoster(w.lock, lock.Signed{})
	a.handsRoster(one)
	a.hearsNothing("past the limit")
	w.keepsRoster("past the limit")
}

// One end knows of rosters and the other does not: it is told nothing of them, and nothing is refused.
func TestAnEngineThatKnowsNoRostersIsSentNone(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	a, old := w.rosterMachine(w.alice), w.machineAt(w.alice, wire.VersionLockCopy)
	a.joins(w.lock)
	old.is(w.lock)
	one := w.lock.Roster(w.key, 1, listOf("m_a")...)
	a.spreads(w.lock, lock.Signed{}, one)
	old.settled()
	w.lock.Change(w.key, locktest.Add(locktest.NewPasskey()))
	old.is(w.lock)
	old.saysOnly(wire.LockNone)
	old.settled()

	// One that takes the version and says nothing of a roster is not known to have none.
	mute := w.rosterMachine(w.alice)
	mute.says(wire.LockOn, w.lock, 2)
	mute.hearsNothing("with no word of a roster")
	mute.saysOnly(wire.LockNone)
	mute.hearsNothing("nor with Lock off")
}

func (m *copyMachine) isListed(seq uint64, ms ...*copyMachine) {
	m.w.t.Helper()
	want := &wire.NetworkRoster{Seq: seq}
	for _, x := range ms {
		key, err := protocol.ParseMachineKey(protocol.KeyAlgEd25519, x.A.Pub)
		if err != nil {
			m.w.t.Fatal(err)
		}
		id := key.ID()
		want.Machines = append(want.Machines, wire.PinnedMachine{Machine: x.ID, KeyVersion: x.KeyVersion, Alg: protocol.KeyAlgEd25519, KeyID: b64(id[:])})
	}
	got := cptest.Expect[wire.NetworkRoster](m.w.t, m.ctl, wait)
	got.Envelope = wire.Envelope{}
	byID := func(a, b wire.PinnedMachine) int {
		return slices.IndexFunc(want.Machines, func(x wire.PinnedMachine) bool { return x == a }) - slices.IndexFunc(want.Machines, func(x wire.PinnedMachine) bool { return x == b })
	}
	slices.SortFunc(got.Machines, byID)
	if !reflect.DeepEqual(got, want) {
		m.w.t.Fatalf("told %+v, want %+v", got, want)
	}
}

func TestAMachineWithLockOffIsToldTheAccountsMachines(t *testing.T) {
	parallel(t)
	// A lease round during the removal finds the machine still signed in and gives everyone the same list again.
	w := rosterWorldOf(t, noLeaseRounds)
	// The world's own two machines are not of this list.
	first := &copyMachine{Machine: w.m, w: w}
	a := w.rosterMachine(w.alice)
	a.hasNoLock()
	a.isListed(1, first, a)
	bobs := w.rosterMachine(w.bob)
	bobs.hasNoLock()
	bobs.isListed(1, bobs)

	b := w.rosterMachine(w.alice)
	a.isListed(2, first, a, b)
	locked := w.rosterMachine(w.alice)
	a.isListed(3, first, a, b, locked)
	locked.joins(w.lock)
	past := w.newLock(w.aliceID)
	head := past.Head()
	b.ctl.Send(&wire.LockPlace{Envelope: cptest.Env(), State: wire.LockOff, LockID: b64(past.ID[:]), Head: b64(head[:]), Seq: 1, Roster: &wire.RosterPlace{}})
	b.isListed(1, first, a, b, locked)
	bobs.hearsNothing("of another account's machines")

	if r := w.alice.Do(http.MethodPost, "/v1/machines/"+b.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("removed: %d %s", r.Status, r.Body)
	}
	a.isListed(4, first, a, locked)
	for v := b.ctl.Recv(wait); v != nil; v = b.ctl.Recv(wait) {
		if n, ok := v.(*wire.NetworkRoster); ok {
			t.Errorf("the machine that was removed is told %+v", n)
		}
	}
	locked.hearsNothing("with Lock on")

	joining := w.rosterMachine(w.alice)
	a.isListed(5, first, a, locked, joining)
	head = w.lock.Head()
	joining.ctl.Send(&wire.LockPlace{Envelope: cptest.Env(), State: wire.LockJoining, LockID: b64(w.lock.ID[:]), Head: b64(head[:]), Roster: &wire.RosterPlace{}})
	if got := joining.heard(); slices.Contains(got, "*wire.NetworkRoster") {
		t.Error("told while it joins a lock")
	}
	joining.saysOnly(wire.LockUnknown)
	joining.hearsNothing("with a lock it cannot read")
}

// The list has nothing to do with whether this control plane carries locks.
func TestTheListGoesWhereLockIsNotRelayedToo(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t, func(s *cptest.Setup) { s.Config.OriginSuffix = "u.app.lem.test" })
	m := w.rosterMachine(w.alice)
	if w.online(w.alice, m) {
		t.Fatal("online before it said where it stands")
	}
	m.hasNoLock()
	m.isListed(1, &copyMachine{Machine: w.m, w: w}, m)
	m.goesBy(w.lock, 1, w.lock.Roster(w.key, 1, listOf("m_a")...))
	m.hands(w.lock, 0, 1)
	m.handsRoster(w.lock.Roster(w.key, 1, listOf("m_a")...))
	m.hearsNothing("with Lock on")
	w.keeps(w.lock, 0)
	w.keepsRoster("where no lock is")
}

func TestARosterAndMachinesToListAreAskedOfAnEngineThatKnowsThem(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	for proto, want := range map[int]*wire.RosterPlace{wire.VersionMachines: {Seq: 3, Head: b64(make([]byte, 32))}, wire.VersionLockCopy: nil} {
		m := w.machineAt(w.alice, proto)
		m.heard()
		body := lockBody(t, m.ID, fmt.Sprint("r-", proto), 0)
		body["roster"], body["machines"] = map[string]any{"seq": 3, "head": b64(make([]byte, 32))}, true
		if r := w.alice.Do(http.MethodPost, "/v1/locks", body); r.Status != http.StatusAccepted {
			t.Fatalf("at %d: %d %s", proto, r.Status, r.Body)
		}
		if req := cptest.Expect[wire.LockRequestMsg](t, m.ctl, wait); !reflect.DeepEqual(req.Roster, want) || req.Machines != (want != nil) {
			t.Errorf("at %d asked %+v and for machines %v, want %+v", proto, req.Roster, req.Machines, want)
		}
	}
}

// Behind everything else of this file: no release meets a machine at the version all of it needs.
func TestNoReleaseCarriesARoster(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	m := w.machine(w.alice)
	m.Proto = []int{wire.Version, wire.VersionLockCopy, wire.VersionMachines}
	m.connect()
	if m.Negotiated != wire.VersionLockCopy {
		t.Fatalf("met at %d", m.Negotiated)
	}
	m.is(w.lock)
	one := w.lock.Roster(w.key, 1, listOf("m_a")...)
	if err := w.h.Core.DB.AddRoster(context.Background(), m.ID, locktest.RPID, w.lock.ID, mustRaw(t, one)); err != nil {
		t.Fatal(err)
	}
	m.connect()
	m.says(wire.LockOn, w.lock, 1)
	m.settled()
	m.saysOnly(wire.LockNone)
	m.settled()
	w.machine(w.alice)
	m.settled()
	m.ctl.SendRaw([]byte(fmt.Sprintf(`{"type":"lock.roster","v":%d,"id":%q,"roster":%q}`, wire.VersionLockCopy, cptest.Env().ID, locktest.Text(one))))
	if code := m.ctl.CloseCode(wait); code != wire.CloseProtocol {
		t.Errorf("a roster handed over: closed %d", code)
	}
}

func mustRaw(t *testing.T, s lock.Signed) []byte {
	t.Helper()
	b, err := s.Encode()
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The list is for as many machines as a signed one can name. The rest are left out, the last added first.
func TestAListOfMachinesIsNoLongerThanARoster(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	a := w.rosterMachine(w.alice)
	for i := range lock.MaxRosterMachines {
		pub, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.h.Core.DB.SQL().Exec(`INSERT INTO machines (id, tenant_id, owner_user_id, alias, public_key, key_version, status, enrollment_id, enrolled_at)
			SELECT ?, tenant_id, owner_user_id, alias, ?, 1, 'active', enrollment_id, enrolled_at + 1 FROM machines WHERE id = ?`, fmt.Sprint("m_n", i), []byte(pub), a.ID); err != nil {
			t.Fatal(err)
		}
	}
	a.hasNoLock()
	got := cptest.Expect[wire.NetworkRoster](t, a.ctl, wait)
	if len(got.Machines) != lock.MaxRosterMachines || !slices.ContainsFunc(got.Machines, func(m wire.PinnedMachine) bool { return m.Machine == a.ID }) {
		t.Fatalf("a list of %d", len(got.Machines))
	}
}

// lists is what of the owner's lists the machine was sent, up to the answer to its report or the end of its session.
func (m *copyMachine) lists() (got []string) {
	m.w.t.Helper()
	m.w.seq++
	m.ctl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: m.StateID, Seq: m.w.seq, Resources: []wire.InventoryItem{},
		Grants: []wire.ShareItem{}, AttachedBy: []wire.Attachment{}})
	for {
		switch v := m.ctl.Recv(wait).(type) {
		case nil, *wire.InventoryAck:
			return got
		case *wire.NetworkRoster, *wire.LockRoster, *wire.LockAsk:
			got = append(got, fmt.Sprintf("%T", v))
		}
	}
}

func TestAMachineRemovedInItsHandshakeIsToldNoMachines(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	m := w.rosterMachine(w.alice)
	if r := w.alice.Do(http.MethodPost, "/v1/machines/"+m.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("removed: %d %s", r.Status, r.Body)
	}
	m.hasNoLock()
	if got := m.lists(); len(got) != 0 {
		t.Fatalf("once removed: sent %v", got)
	}
	w.machine(w.alice)
	if got := m.lists(); len(got) != 0 {
		t.Fatalf("of a machine added after: sent %v", got)
	}
}

func TestAMachineThatDoesNotReadItsListHoldsUpNoRemoval(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t, noLeaseRounds)
	stuck, m := w.rosterMachine(w.alice), w.rosterMachine(w.alice)
	stuck.hasNoLock()
	stuck.heard()
	w.h.Core.Hub.HoldFullEngine(t, stuck.ID)
	answer := make(chan *cptest.Response, 1)
	go func() { answer <- w.alice.Do(http.MethodPost, revokePath(m.ID), nil) }()
	select {
	case r := <-answer:
		if r.Status != http.StatusNoContent {
			t.Errorf("revoke: %d %s", r.Status, r.Body)
		}
	case <-time.After(wait):
		t.Error("the removal waits for a machine that does not read its list")
	}
}

// The machine goes as what it is to be sent has been read.
func TestAMachineRemovedMeanwhileIsSentNoList(t *testing.T) {
	parallel(t)
	for what, says := range map[string]func(m *copyMachine, l *locktest.Lock, three lock.Signed){
		"the account's machines": func(m *copyMachine, _ *locktest.Lock, _ lock.Signed) { m.hasNoLock() },
		"the signed list":        func(m *copyMachine, l *locktest.Lock, _ lock.Signed) { m.goesBy(l, 1, lock.Signed{}) },
		"the question for one":   func(m *copyMachine, l *locktest.Lock, three lock.Signed) { m.goesBy(l, 1, three) },
	} {
		w := rosterWorldOf(t, noLeaseRounds)
		a, m := w.rosterMachine(w.alice), w.rosterMachine(w.alice)
		a.joins(w.lock)
		two, three := w.lock.Roster(w.key, 2, listOf("m_a")...), w.lock.Roster(w.key, 3, listOf("m_b")...)
		a.spreads(w.lock, lock.Signed{}, two)
		reached := make(chan struct{}, 1)
		w.h.Core.Hub.BeforeListed(func() {
			if _, err := w.h.Core.DB.RevokeMachine(context.Background(), m.ID, time.Now(), audit.Event{Type: audit.MachineRevoked}); err != nil {
				t.Error(err)
			}
			select {
			case reached <- struct{}{}:
			default:
			}
		})
		says(m, w.lock, three)
		if got := m.lists(); len(got) != 0 {
			t.Errorf("%s: sent %v", what, got)
		}
		select {
		case <-reached:
		default:
			t.Errorf("%s: there was nothing to send", what)
		}
		m.handsRoster(three)
		m.lists()
		w.keepsRoster(what+", and one from it", two)
	}
}

func TestTheListHasEachMachinesKeyVersion(t *testing.T) {
	parallel(t)
	w := rosterWorldOf(t)
	first, a := &copyMachine{Machine: w.m, w: w}, w.rosterMachine(w.alice)
	if _, err := w.h.Core.DB.SQL().Exec(`UPDATE machines SET key_version = 2 WHERE id = ?`, first.ID); err != nil {
		t.Fatal(err)
	}
	first.KeyVersion = 2
	a.hasNoLock()
	a.isListed(1, first, a)
}

// A Change took away the origin it was signed at.
func TestALapsedRosterIsSentToNobody(t *testing.T) {
	const other = "https://lem.app.lem.test"
	origins := func(o ...string) func(*lock.Trust) { return func(t *lock.Trust) { t.Origins = o } }
	parallel(t)
	w := rosterWorldOf(t)
	w.lock.Change(w.key, origins(locktest.Origin, other))
	a := w.rosterMachine(w.alice)
	a.joins(w.lock)
	one := w.other.SignAt(other, w.lock.Roster(w.other, 1, listOf("m_a")...).Statement)
	a.spreads(w.lock, lock.Signed{}, one)
	w.lock.Change(w.key, origins(locktest.Origin))
	a.joins(w.lock)
	w.keepsRoster("lapsed", one)
	b := w.rosterMachine(w.alice)
	b.goesBy(w.lock, 3, lock.Signed{})
	b.hearsNothing("with the newest Change")
	behind := w.rosterMachine(w.alice)
	behind.goesBy(w.lock, 2, lock.Signed{})
	behind.isGiven(w.lock, 2, 3)
	behind.hearsNothing("before the Change it lapsed by")

	again := w.key.Sign(one.Statement)
	a.goesBy(w.lock, 3, again)
	a.isAskedForRoster(w.lock, lock.Signed{})
	a.handsRoster(again)
	b.isGivenRoster(again)
}
