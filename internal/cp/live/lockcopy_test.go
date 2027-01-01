// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The owner's lock with two passkeys. A machine waits an hour for its first message, so that nothing
// but what it says makes it online.
type copyWorld struct {
	*sworld
	key, other *locktest.Passkey
	lock       *locktest.Lock
	made       int
}

func placeWait(d time.Duration) func(*cptest.Setup) {
	return func(s *cptest.Setup) { s.Server.Timing.LockPlace = d }
}

func copyWorldOf(t *testing.T, opts ...func(*cptest.Setup)) *copyWorld {
	t.Helper()
	w := &copyWorld{sworld: sharingSetup(t, false, append([]func(*cptest.Setup){placeWait(time.Hour)}, opts...)...),
		key: locktest.NewPasskey(), other: locktest.NewPasskey()}
	w.lock = w.newLock(w.aliceID)
	return w
}

func (w *copyWorld) newLock(account string) *locktest.Lock {
	return locktest.New(account, w.key, locktest.NewBrowser(), time.Now(), time.Hour, w.other)
}

// A machine and its control session.
type copyMachine struct {
	*cptest.Machine
	w   *copyWorld
	ctl *cptest.Socket
}

func (w *copyWorld) machine(b *cptest.Browser) *copyMachine {
	w.t.Helper()
	return w.machineAt(b, wire.VersionLockCopy)
}

func (w *copyWorld) machineAt(b *cptest.Browser, proto int) *copyMachine {
	w.t.Helper()
	w.made++
	m := &copyMachine{Machine: cptest.EnrollMachine(w.t, b, w.h.NewEngine(fmt.Sprintf("198.51.100.%d", w.made))), w: w}
	m.Proto = []int{wire.Version, wire.VersionSealed, proto}
	m.connect()
	if m.Negotiated != proto {
		w.t.Fatalf("met at %d", m.Negotiated)
	}
	return m
}

func (m *copyMachine) connect() {
	m.w.t.Helper()
	if m.ctl != nil {
		m.ctl.Close()
	}
	m.ctl = m.Greet(m.w.t, m.w.h)
}

func b64(b []byte) string { return protocol.EncodeBase64URL(b) }

func headAt(t *testing.T, l *locktest.Lock, seq int) [32]byte {
	t.Helper()
	if seq == 1+len(l.Changes) {
		return l.Head()
	}
	s := l.Changes[seq-1].Statement
	if both, err := lock.DecodeChangeWithPass(s); err == nil {
		return both.Change.Prev
	}
	c, err := lock.DecodeChange(s)
	if err != nil {
		t.Fatal(err)
	}
	return c.Prev
}

// says is where the machine stands: at a state of l, by its sequence number.
func (m *copyMachine) says(state string, l *locktest.Lock, seq int) {
	m.w.t.Helper()
	head := headAt(m.w.t, l, seq)
	m.ctl.Send(&wire.LockPlace{Envelope: cptest.Env(), State: state, LockID: b64(l.ID[:]), Head: b64(head[:]), Seq: seq})
}

func (m *copyMachine) saysOnly(state string) {
	m.ctl.Send(&wire.LockPlace{Envelope: cptest.Env(), State: state})
}

// changes is the part of l after one state and up to another, from the First on where that is 0.
func changes(t *testing.T, l *locktest.Lock, after, to int) *wire.LockChanges {
	t.Helper()
	head := headAt(t, l, to)
	m := &wire.LockChanges{Envelope: cptest.Env(), LockID: b64(l.ID[:]), Head: b64(head[:]), Changes: []string{}}
	if after == 0 {
		m.First, m.Genesis, after = locktest.Text(l.First), b64(l.Genesis), 1
	}
	for _, c := range l.Changes[after-1 : to-1] {
		m.Changes = append(m.Changes, locktest.Text(c))
	}
	return m
}

func (m *copyMachine) hands(l *locktest.Lock, after, to int) {
	m.w.t.Helper()
	m.ctl.Send(changes(m.w.t, l, after, to))
}

func (m *copyMachine) isAsked(l *locktest.Lock, after int) {
	m.w.t.Helper()
	want := wire.LockAsk{LockID: b64(l.ID[:]), Seq: after}
	if after > 0 {
		head := headAt(m.w.t, l, after)
		want.Head = b64(head[:])
	}
	got := *cptest.Expect[wire.LockAsk](m.w.t, m.ctl, wait)
	got.Envelope = wire.Envelope{}
	if got != want {
		m.w.t.Fatalf("asked for %+v, want %+v", got, want)
	}
}

func (m *copyMachine) isGiven(l *locktest.Lock, after, to int) {
	m.w.t.Helper()
	want, got := changes(m.w.t, l, after, to), cptest.Expect[wire.LockChanges](m.w.t, m.ctl, wait)
	if got.LockID != want.LockID || got.Head != want.Head || got.First != want.First || got.Genesis != want.Genesis || !slices.Equal(got.Changes, want.Changes) {
		m.w.t.Fatalf("given %d Changes up to %s, want %d up to %s", len(got.Changes), got.Head, len(want.Changes), want.Head)
	}
}

// settled returns once the control plane has handled all that the machine sent, and has sent it nothing.
func (m *copyMachine) settled() {
	m.w.t.Helper()
	m.w.seq++
	m.SnapshotV2(m.w.t, m.ctl, m.w.seq, nil, nil)
}

// is puts the machine at the newest state of l, and the copy with it.
func (m *copyMachine) is(l *locktest.Lock) {
	m.w.t.Helper()
	n := 1 + len(l.Changes)
	if kept := m.w.kept(l); len(kept) < n {
		m.says(wire.LockOn, l, n)
		m.isAsked(l, len(kept))
		m.hands(l, len(kept), n)
	} else {
		m.says(wire.LockOn, l, n)
	}
	m.settled()
	m.w.keeps(l, n)
}

func (w *copyWorld) kept(l *locktest.Lock) []string {
	w.t.Helper()
	rows, err := w.h.Core.DB.SQL().Query(`SELECT signed FROM lock_statements WHERE lock_id = ? ORDER BY owner_user_id, seq`, l.ID[:])
	if err != nil {
		w.t.Fatal(err)
	}
	defer rows.Close()
	var out []string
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

func (w *copyWorld) keeps(l *locktest.Lock, n int) {
	w.t.Helper()
	var want []string
	if n > 0 {
		all := changes(w.t, l, 0, n)
		want = append([]string{all.First}, all.Changes...)
	}
	if got := w.kept(l); !slices.Equal(got, want) {
		w.t.Fatalf("%d statements kept, want the lock's first %d", len(got), n)
	}
}

func (w *copyWorld) online(b *cptest.Browser, m *copyMachine) bool {
	w.t.Helper()
	ms := cptest.Body[wire.MachineListResponse](w.t, b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response").Machines
	i := slices.IndexFunc(ms, func(x wire.MachineSummary) bool { return x.MachineID == m.ID })
	return i >= 0 && ms[i].Online
}

func TestAMachineIsSentWhatItLacksBeforeItIsOnline(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	w.lock.Change(w.key, locktest.Remove(1))
	w.lock.Change(w.key, locktest.NewEpoch)
	w.machine(w.alice).is(w.lock)

	behind := w.machine(w.alice)
	behind.says(wire.LockOn, w.lock, 1)
	var got []string
	for !slices.Contains(got, "*wire.AgentView") {
		v := behind.ctl.Recv(wait)
		if v == nil {
			t.Fatalf("never online, after %v", got)
		}
		got = append(got, fmt.Sprintf("%T", v))
		if m, ok := v.(*wire.LockChanges); ok && !slices.Equal(m.Changes, changes(t, w.lock, 1, 3).Changes) {
			t.Fatalf("given %d Changes, not the two it lacks", len(m.Changes))
		}
	}
	if want := []string{"*wire.LockChanges", "*wire.AgentView"}; !slices.Equal(got, want) {
		t.Fatalf("sent %v, want %v: what goes to a machine as it comes online is after what it lacked", got, want)
	}
	eventually(t, "the machine online", func() bool { return w.online(w.alice, behind) })
}

func TestAMachineIsNotKeptOfflineForItsLock(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	m := w.machine(w.alice)
	m.settled()
	if !w.online(w.alice, m) {
		t.Error("offline after it said something else first")
	}
	quick := copyWorldOf(t, placeWait(50*time.Millisecond))
	silent := quick.machine(quick.alice)
	eventually(t, "a machine that says nothing online", func() bool { return quick.online(quick.alice, silent) })
	silent.says(wire.LockOn, quick.lock, 1)
	silent.isAsked(quick.lock, 0)
}

// A Change kept between a machine's comparison and its coming online reaches it all the same.
func TestAChangeKeptWhileAMachineConnectsReachesIt(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	first := w.machine(w.alice)
	first.is(w.lock)
	late := w.machine(w.alice)
	compared, goOn := make(chan struct{}), make(chan struct{})
	defer close(goOn)
	var o once
	w.h.Core.Hub.BeforeAttach(o.fire(func() { close(compared); <-goOn }))
	o.armed.Store(true)
	late.says(wire.LockOn, w.lock, 1)
	select {
	case <-compared:
	case <-time.After(wait):
		t.Fatal("the machine was not compared before it came online")
	}
	w.lock.Change(w.key, locktest.Remove(1))
	first.is(w.lock)
	late.isGiven(w.lock, 1, 2)
}

func TestALongLockGoesInParts(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	short := w.lock
	for range 150 {
		short.Change(w.key, locktest.NewEpoch)
	}
	keys := make([]*locktest.Passkey, lock.MaxPasskeys)
	for i := range keys {
		keys[i] = locktest.NewLongPasskey()
	}
	long := locktest.New(w.aliceID, keys[0], locktest.NewBrowser(), time.Now(), time.Hour, keys[1:]...)
	for range 30 {
		long.Change(keys[0], locktest.NewEpoch)
	}
	for name, c := range map[string]struct {
		lock  *locktest.Lock
		parts int
	}{"of many Changes": {short, 3}, "of large Changes": {long, 4}} {
		l := c.lock
		n := 1 + len(l.Changes)
		m := w.machine(w.alice)
		m.says(wire.LockOn, l, n)
		for at := 0; at < n; at = min(at+8, n) {
			m.isAsked(l, at)
			m.hands(l, at, min(at+8, n))
		}
		m.settled()
		w.keeps(l, n)

		// Added with this lock, and with nothing of it but where it has to get.
		head := l.Head()
		joining := w.machine(w.alice)
		joining.ctl.Send(&wire.LockPlace{Envelope: cptest.Env(), State: wire.LockJoining, LockID: b64(l.ID[:]), Head: b64(head[:])})
		var got []string
		parts := 0
		for ; len(got) < n; parts++ {
			p := cptest.Expect[wire.LockChanges](t, joining.ctl, wait)
			if p.First != "" {
				got = append(got, p.First)
			}
			got = append(got, p.Changes...)
			if at := headAt(t, l, len(got)); p.Head != b64(at[:]) {
				t.Fatalf("%s: part %d does not end at the head it names", name, parts)
			}
		}
		if want := changes(t, l, 0, n); !slices.Equal(got, append([]string{want.First}, want.Changes...)) || parts != c.parts {
			t.Fatalf("%s: %d statements in %d parts, want %d in %d", name, len(got), parts, n, c.parts)
		}
		joining.settled()
	}
}

func TestAChangeIsPassedOnToTheOwnersMachinesOfThatLock(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	a, b, without, bobs := w.machine(w.alice), w.machine(w.alice), w.machine(w.alice), w.machine(w.bob)
	a.is(w.lock)
	b.is(w.lock)
	without.saysOnly(wire.LockNone)
	bobs.says(wire.LockOn, w.lock, 1)
	bobs.isAsked(w.lock, 0)
	w.lock.Change(w.key, locktest.Remove(1))
	a.is(w.lock)
	b.isGiven(w.lock, 1, 2)
	// One that could not take it says the same again. It is not sent it again on this connection.
	b.says(wire.LockOn, w.lock, 1)
	for _, m := range []*copyMachine{a, b, without, bobs} {
		m.settled()
	}
	b.connect()
	b.says(wire.LockOn, w.lock, 1)
	b.isGiven(w.lock, 1, 2)
}

// The same Change alone and in one touch with a pass makes the same state from other bytes.
func TestLockCopyComparesHeadsAndNotBytes(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	a, b := w.machine(w.alice), w.machine(w.alice)
	mine, theirs := *w.lock, *w.lock
	added := locktest.Add(locktest.NewPasskey())
	mine.Change(w.key, added)
	theirs.Adopt(theirs.NextWithPass(w.key, locktest.NewBrowser(), time.Now(), time.Hour, added))
	if mine.Head() != theirs.Head() {
		t.Fatal("two states")
	}
	a.is(&mine)
	b.says(wire.LockOn, &theirs, 2)
	b.settled()

	next := theirs.Change(w.key, locktest.NewEpoch)
	b.says(wire.LockOn, &theirs, 3)
	b.isAsked(&mine, 2)
	b.hands(&theirs, 2, 3)
	b.settled()
	mine.Adopt(next)
	w.keeps(&mine, 3)
	a.isGiven(&mine, 2, 3)
}

// Asked before another machine handed the same Change over, a machine answers with one that the copy has
// by then in other bytes, and is asked again for what follows.
func TestAMachineOvertakenByAnotherIsAskedAgain(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	a, b := w.machine(w.alice), w.machine(w.alice)
	a.is(w.lock)
	mine, theirs := *w.lock, *w.lock
	added := locktest.Add(locktest.NewPasskey())
	mine.Change(w.key, added)
	theirs.Adopt(theirs.NextWithPass(w.key, locktest.NewBrowser(), time.Now(), time.Hour, added))
	mine.Adopt(theirs.Change(w.key, locktest.NewEpoch))

	b.says(wire.LockOn, &theirs, 3)
	b.isAsked(w.lock, 1)
	a.says(wire.LockOn, &mine, 2)
	a.isAsked(w.lock, 1)
	a.hands(&mine, 1, 2)
	a.settled()
	b.hands(&theirs, 1, 3)
	b.isAsked(&mine, 2)
	b.hands(&theirs, 2, 3)
	b.settled()
	w.keeps(&mine, 3)
}

func TestLockCopyIsForTheOwnersMachinesAlone(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	w.lock.Change(w.key, locktest.NewEpoch)
	alices, bobs := w.machine(w.alice), w.machine(w.bob)
	alices.is(w.lock)

	// Bob's machine knows all there is to know of the lock, and learns nothing: it is asked as for any
	// lock nobody has, and what it hands over is another account's.
	head := w.lock.Head()
	bobs.ctl.Send(&wire.LockPlace{Envelope: cptest.Env(), State: wire.LockJoining, LockID: b64(w.lock.ID[:]), Head: b64(head[:])})
	bobs.says(wire.LockOn, w.lock, 1)
	bobs.isAsked(w.lock, 0)
	bobs.hands(w.lock, 0, 2)
	bobs.says(wire.LockOff, w.lock, 1)
	bobs.saysOnly(wire.LockNone)
	bobs.settled()
	w.keeps(w.lock, 2)

	// Nor does one of alice's that says it is on another lock than the one it hands over.
	other := w.newLock(w.aliceID)
	alices.hands(other, 0, 1)
	alices.settled()
	w.keeps(other, 0)

	for name, sig := range map[string]*cptest.Socket{"the owner's browser": w.alice.Signal(), "a guest's": w.bob.Signal()} {
		part := changes(t, w.lock, 0, 1)
		sig.SendRaw([]byte(`{"type":"lock.changes","v":1,"id":"` + part.ID + `","lock_id":"` + part.LockID + `","head":"` + part.Head +
			`","first":"` + part.First + `","genesis":"` + part.Genesis + `","changes":[]}`))
		if code := sig.CloseCode(wait); code != wire.SignalingProtocol {
			t.Errorf("%s hands Changes over: closed %d", name, code)
		}
	}
	alices.ctl.Send(&wire.LockAsk{Envelope: cptest.Env(), LockID: b64(w.lock.ID[:])})
	if code := alices.ctl.CloseCode(wait); code != wire.CloseProtocol {
		t.Errorf("a machine asks the control plane: closed %d", code)
	}
	w.keeps(w.lock, 2)
}

func TestLockCopyKeepsOnlyWhatVerifies(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	a, b := w.machine(w.alice), w.machine(w.alice)
	a.is(w.lock)
	b.is(w.lock)
	forged := *w.lock
	c := forged.Next(w.key.Impostor(), locktest.Remove(1))
	bad := changes(t, w.lock, 0, 1)
	bad.First, bad.Genesis, bad.Changes = "", "", []string{locktest.Text(c)}
	a.ctl.Send(bad)
	a.settled()
	b.settled()
	w.keeps(w.lock, 1)
}

func TestLockCopyKeepsTheFirstOfTwoBranches(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	a, b := w.machine(w.alice), w.machine(w.alice)
	a.is(w.lock)
	b.is(w.lock)
	rival := *w.lock
	rival.Change(w.other, locktest.NewEpoch)
	w.lock.Change(w.key, locktest.NewEpoch)
	a.is(w.lock)
	b.isGiven(w.lock, 1, 2)
	b.says(wire.LockOn, &rival, 2)
	b.settled()
	rival.Change(w.other, locktest.NewEpoch)
	b.says(wire.LockOn, &rival, 3)
	b.isAsked(w.lock, 2)
	b.hands(&rival, 2, 3)
	b.hands(&rival, 1, 3)
	b.settled()
	a.settled()
	w.keeps(w.lock, 2)
	w.lock.Change(w.key, locktest.NewEpoch)
	a.is(w.lock)
	b.says(wire.LockOn, &rival, 2)
	b.settled()
	b.connect()
	b.says(wire.LockOn, &rival, 2)
	b.settled()
}

func TestAPartCostsNoOtherAccountAnything(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	a, b, bobs := w.machine(w.alice), w.machine(w.alice), w.machine(w.bob)
	for _, m := range []*copyMachine{a, b, bobs} {
		m.saysOnly(wire.LockUnknown)
		m.settled()
	}
	if got := w.h.Core.Hub.LockPassedTo(a.ID); !slices.Equal(got, []string{b.ID}) {
		t.Fatalf("a part of %s is compared for %v, want %s alone", a.ID, got, b.ID)
	}
}

func TestAnUnknownLockIsNotNone(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	m := w.machine(w.alice)
	m.is(w.lock)
	m.saysOnly(wire.LockUnknown)
	m.settled()
	m.connect()
	m.saysOnly(wire.LockUnknown)
	m.settled()
	w.keeps(w.lock, 1)
	m.saysOnly(wire.LockNone)
	m.settled()
	w.keeps(w.lock, 0)
}

func TestLockCopyGoesWithTheLock(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	a, b, off := w.machine(w.alice), w.machine(w.alice), w.machine(w.alice)
	a.is(w.lock)
	b.is(w.lock)
	off.is(w.lock)
	off.ctl.Close()
	w.lock.Change(w.key, locktest.TurnOff)
	a.says(wire.LockOff, w.lock, 2)
	a.isAsked(w.lock, 1)
	a.hands(w.lock, 1, 2)
	b.isGiven(w.lock, 1, 2)
	b.says(wire.LockOff, w.lock, 2)
	a.settled()
	b.settled()
	w.keeps(w.lock, 2)

	off.connect()
	off.says(wire.LockOn, w.lock, 1)
	off.isGiven(w.lock, 1, 2)
	off.says(wire.LockOff, w.lock, 2)
	off.settled()
	w.keeps(w.lock, 0)
	a.connect()
	a.says(wire.LockOff, w.lock, 2)
	a.settled()
	w.keeps(w.lock, 0)
}

// What it hands over is for the others.
func TestAMachineThatIsOffHoldsNoPlace(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	a, off := w.machine(w.alice), w.machine(w.alice)
	a.is(w.lock)
	w.lock.Change(w.key, locktest.NewEpoch)
	w.lock.Change(w.key, locktest.TurnOff)
	off.says(wire.LockOff, w.lock, 3)
	off.isAsked(w.lock, 1)
	off.hands(w.lock, 1, 2)
	off.isAsked(w.lock, 2)
	a.isGiven(w.lock, 1, 2)
	a.saysOnly(wire.LockNone)
	a.settled()
	w.keeps(w.lock, 0)
}

// The machine turned off on the other branch cannot hand its Change over, and holds the copy no longer.
func TestASplitCopyGoesWithTheLock(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	a, b := w.machine(w.alice), w.machine(w.alice)
	a.is(w.lock)
	b.is(w.lock)
	rival := *w.lock
	rival.Change(w.other, locktest.NewEpoch)
	rival.Change(w.other, locktest.TurnOff)
	b.says(wire.LockOff, &rival, 3)
	b.isAsked(w.lock, 1)
	b.settled()
	w.lock.Change(w.key, locktest.NewEpoch)
	a.is(w.lock)
	b.hands(&rival, 1, 3)
	b.isAsked(w.lock, 2)
	b.hands(&rival, 2, 3)
	b.settled()
	w.keeps(w.lock, 2)
	w.lock.Change(w.key, locktest.TurnOff)
	a.says(wire.LockOff, w.lock, 3)
	a.settled()
	w.keeps(w.lock, 0)
}

func TestAFullCopyGoesWithTheLock(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	keys := make([]*locktest.Passkey, lock.MaxPasskeys)
	for i := range keys {
		keys[i] = locktest.NewLongPasskey()
	}
	l := locktest.New(w.aliceID, keys[0], locktest.NewBrowser(), time.Now(), time.Hour, keys[1:]...)
	bytes := func(s lock.Signed) []byte {
		b, err := s.Encode()
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	first := bytes(l.First)
	part := store.LockPart{LockID: l.ID, First: first, Genesis: l.Genesis, Head: l.Head()}
	for size := len(first) + len(l.Genesis); ; {
		c := bytes(l.Change(keys[0], locktest.NewEpoch))
		if size += len(c); size > store.MaxLockCopy {
			break
		}
		part.Changes, part.Head = append(part.Changes, c), l.Head()
	}
	full := 1 + len(part.Changes)
	a, b := w.machine(w.alice), w.machine(w.alice)
	for _, m := range []*copyMachine{a, b} {
		if err := w.h.Core.DB.AddLockPart(context.Background(), m.ID, locktest.RPID, part); err != nil {
			t.Fatal(err)
		}
	}
	l.Changes = l.Changes[:full-1]
	state, err := lock.Start(l.ID, l.First, l.Genesis, l.Changes, part.Head)
	if err != nil {
		t.Fatal(err)
	}
	l.State = state
	l.Change(keys[0], locktest.TurnOff)
	a.says(wire.LockOff, l, full+1)
	a.isAsked(l, full)
	a.hands(l, full, full+1)
	a.settled()
	if n := len(w.kept(l)); n != full {
		t.Fatalf("%d statements kept while a machine is on, want %d", n, full)
	}
	b.says(wire.LockOff, l, full+1)
	b.settled()
	w.keeps(l, 0)
}

func TestLockPartsAreLimited(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	good := w.lock
	good.Change(w.key, locktest.NewEpoch)
	spend := func(m *copyMachine, n int) {
		m.says(wire.LockOn, good, 2)
		m.isAsked(good, 0)
		junk := changes(t, good, 0, 1)
		junk.Genesis = strings.Repeat("A", 172)
		for range n {
			m.ctl.Send(junk)
		}
		m.settled()
	}
	a, b, c := w.machine(w.alice), w.machine(w.alice), w.machine(w.alice)
	spend(a, live.LockPartsPerMachine)
	a.hands(good, 0, 2)
	a.settled()
	w.keeps(good, 0)
	bobs := w.newLock(w.bobID)
	w.machine(w.bob).is(bobs)

	spend(b, live.LockPartsPerUser-live.LockPartsPerMachine-1)
	c.is(good)
	d := w.machine(w.alice)
	good.Change(w.key, locktest.NewEpoch)
	d.says(wire.LockOn, good, 3)
	d.isAsked(good, 2)
	d.hands(good, 2, 3)
	d.settled()
	if n := len(w.kept(good)); n != 2 {
		t.Fatalf("%d statements kept past the account's limit, want 2", n)
	}
}

// Refused as it is read, before anything of it is decoded.
func TestALockPartOverItsCapEndsTheSession(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	for name, statements := range map[string][]string{
		"bytes":      slices.Repeat([]string{strings.Repeat("A", 30720)}, 5),
		"statements": slices.Repeat([]string{strings.Repeat("A", 16)}, 65),
	} {
		m := w.machine(w.alice)
		m.says(wire.LockOn, w.lock, 1)
		m.isAsked(w.lock, 0)
		part := changes(t, w.lock, 0, 1)
		m.ctl.SendRaw([]byte(fmt.Sprintf(`{"type":"lock.changes","v":%d,"id":%q,"lock_id":%q,"head":%q,"first":%q,"genesis":%q,"changes":["%s"]}`,
			wire.VersionLockCopy, part.ID, part.LockID, part.Head, part.First, part.Genesis, strings.Join(statements, `","`))))
		if code := m.ctl.CloseCode(wait); code != wire.CloseProtocol {
			t.Errorf("too many %s: closed %d", name, code)
		}
	}
	w.keeps(w.lock, 0)
}

func TestAnEngineFromBeforeTheLockCopyIsAsItWas(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t)
	a := w.machine(w.alice)
	a.is(w.lock)
	for _, proto := range [][]int{{wire.Version, wire.VersionSealed, wire.VersionSessionsList}, stableProto, {wire.Version}} {
		old := w.machine(w.alice)
		old.Proto = proto
		old.ctl.Close()
		old.ctl = old.Connect(t, w.h)
		if old.Negotiated != proto[len(proto)-1] || !w.online(w.alice, old) {
			t.Fatalf("%v: at %d, not online as it connects", proto, old.Negotiated)
		}
		w.lock.Change(w.key, locktest.NewEpoch)
		a.is(w.lock)
		if v := old.ctl.Recv(200 * time.Millisecond); v != nil {
			if _, ok := v.(*wire.AgentView); !ok {
				t.Fatalf("%v: sent %T", proto, v)
			}
		}
		old.ctl.SendRaw([]byte(fmt.Sprintf(`{"type":"lock.place","v":%d,"id":%q,"state":"none"}`, old.Negotiated, cptest.Env().ID)))
		if code := old.ctl.CloseCode(wait); code != wire.CloseProtocol {
			t.Errorf("%v: lock.place: closed %d", proto, code)
		}
	}
}

func TestLockIsNotKeptWhereItIsNotRelayed(t *testing.T) {
	parallel(t)
	w := copyWorldOf(t, func(s *cptest.Setup) { s.Config.OriginSuffix = "u.app.lem.test" })
	m := w.machine(w.alice)
	eventually(t, "the machine online", func() bool { return w.online(w.alice, m) })
	m.says(wire.LockOn, w.lock, 1)
	m.hands(w.lock, 0, 1)
	m.settled()
	w.keeps(w.lock, 0)
}
