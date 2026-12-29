// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

type lockWorld struct {
	*shareWorld
	key, other *locktest.Passkey
	lock       *locktest.Lock
}

// The owner's lock with two passkeys, and a machine of bob's beside the owner's three.
func newLockWorld(t *testing.T) *lockWorld {
	t.Helper()
	w := newShareWorld(t)
	if err := approve(t, w.db, "e_bob", "t_bob", bob, "bob's box", w.now); err != nil {
		t.Fatal(err)
	}
	if _, err := w.db.ConfirmEnrollment(context.Background(), store.Confirmation{EnrollmentID: "e_bob", NewMachineID: "m_bob",
		ContinuityHash: []byte{9}, Now: w.now}); err != nil {
		t.Fatal(err)
	}
	l := &lockWorld{shareWorld: w, key: locktest.NewPasskey(), other: locktest.NewPasskey()}
	l.lock = l.newLock(owner)
	return l
}

func (w *lockWorld) newLock(account string) *locktest.Lock {
	return locktest.New(account, w.key, locktest.NewBrowser(), w.now, time.Hour, w.other)
}

func raw(t *testing.T, s lock.Signed) []byte {
	t.Helper()
	b, err := s.Encode()
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func part(t *testing.T, l *locktest.Lock, changes ...lock.Signed) store.LockPart {
	t.Helper()
	p := store.LockPart{LockID: l.ID, Head: l.Head()}
	for _, c := range changes {
		p.Changes = append(p.Changes, raw(t, c))
	}
	return p
}

func whole(t *testing.T, l *locktest.Lock) store.LockPart {
	t.Helper()
	p := part(t, l, l.Changes...)
	p.First, p.Genesis = raw(t, l.First), l.Genesis
	return p
}

func (w *lockWorld) add(machine string, p store.LockPart) error {
	return w.db.AddLockPart(context.Background(), machine, locktest.RPID, p)
}

func (w *lockWorld) mustAdd(t *testing.T, machine string, p store.LockPart) {
	t.Helper()
	if err := w.add(machine, p); err != nil {
		t.Fatalf("%s: %v", machine, err)
	}
}

func (w *lockWorld) remove(t *testing.T, machine string) {
	t.Helper()
	if _, err := w.db.RevokeMachine(context.Background(), machine, w.now, audit.Event{Type: audit.MachineRevoked, ActorID: owner}); err != nil {
		t.Fatal(err)
	}
}

func (w *lockWorld) leave(t *testing.T, machine string) {
	t.Helper()
	if err := w.db.LeaveLock(context.Background(), machine); err != nil {
		t.Fatal(err)
	}
}

func (w *lockWorld) stored(t *testing.T) [2][][]any {
	t.Helper()
	_, statements := dump(t, w.db.SQL(), `SELECT owner_user_id, lock_id, seq, genesis, signed, head, locked FROM lock_statements ORDER BY 1, 2, 3`)
	_, machines := dump(t, w.db.SQL(), `SELECT machine_id, owner_user_id, lock_id, seq FROM lock_machines ORDER BY 1`)
	return [2][][]any{statements, machines}
}

// The signed bytes kept of a lock, in order.
func (w *lockWorld) kept(t *testing.T, l *locktest.Lock) [][]byte {
	t.Helper()
	rows, err := w.db.SQL().Query(`SELECT signed FROM lock_statements WHERE owner_user_id = ? AND lock_id = ? ORDER BY seq`, owner, l.ID[:])
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out [][]byte
	for rows.Next() {
		var b []byte
		if err := rows.Scan(&b); err != nil {
			t.Fatal(err)
		}
		out = append(out, b)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func (w *lockWorld) wantKept(t *testing.T, l *locktest.Lock) {
	t.Helper()
	p := whole(t, l)
	if got := w.kept(t, l); !reflect.DeepEqual(got, append([][]byte{p.First}, p.Changes...)) {
		t.Fatalf("%d statements kept, not the %d the machine holds", len(got), 1+len(p.Changes))
	}
}

func (w *lockWorld) wantPlaces(t *testing.T, want map[string]int64) {
	t.Helper()
	got := map[string]int64{}
	for _, m := range w.stored(t)[1] {
		got[m[0].(string)] = m[3].(int64)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("machines are at %v, want %v", got, want)
	}
}

func (w *lockWorld) wantNothing(t *testing.T) {
	t.Helper()
	if s := w.stored(t); len(s[0]) != 0 || len(s[1]) != 0 {
		t.Fatalf("still kept: %d statements, machines %v", len(s[0]), s[1])
	}
}

func (w *lockWorld) wantRefused(t *testing.T, machine string, p store.LockPart, want error) {
	t.Helper()
	before := w.stored(t)
	if err := w.add(machine, p); !errors.Is(err, want) {
		t.Errorf("got %v, want %v", err, want)
	}
	if !reflect.DeepEqual(w.stored(t), before) {
		t.Error("a refused part changed what is stored")
	}
}

func TestLockCopyIsWhatTheMachinesHold(t *testing.T) {
	w := newLockWorld(t)
	l := w.lock
	w.mustAdd(t, "m_0", whole(t, l))
	first := l.Head()
	added := l.Change(w.key, locktest.Add(locktest.NewPasskey()))
	browser := locktest.NewBrowser()
	removed := l.NextWithPass(w.key, browser, w.now, time.Hour, locktest.Remove(1))
	l.Adopt(removed)
	w.mustAdd(t, "m_0", part(t, l, added, removed))
	w.wantKept(t, l)
	if got := w.stored(t)[0][0][3]; !reflect.DeepEqual(got, any(l.Genesis)) {
		t.Fatalf("genesis %x", got)
	}

	// Another touch for the same Change is another signature, not another Change.
	again := whole(t, l)
	again.Changes[0] = raw(t, w.key.Sign(added.Statement))
	w.mustAdd(t, "m_1", again)
	w.mustAdd(t, "m_2", store.LockPart{LockID: l.ID, Head: first})
	w.wantKept(t, l)
	w.wantPlaces(t, map[string]int64{"m_0": 3, "m_1": 3, "m_2": 1})
}

func TestLockCopyTakesOnlyWhatVerifies(t *testing.T) {
	w := newLockWorld(t)
	l := w.lock
	l.Change(w.key, locktest.Remove(1))
	w.mustAdd(t, "m_0", whole(t, l))

	stranger := locktest.NewPasskey()
	next := func(p *locktest.Passkey, bend func(*lock.Trust)) store.LockPart {
		ahead := *l
		ahead.Changes = slices.Clone(l.Changes)
		s := l.Next(p, bend)
		out := part(t, l, s)
		// The head the Change would make, so that nothing but its signature is wrong.
		ahead.Adopt(l.Next(w.key, bend))
		out.Head = ahead.Head()
		return out
	}
	keep := func(*lock.Trust) {}
	w.wantRefused(t, "m_0", next(stranger, keep), lock.ErrNotSigned)
	w.wantRefused(t, "m_0", next(w.key.Impostor(), keep), lock.ErrNotSigned)
	t.Run("signed by a passkey that was removed", func(t *testing.T) { w.wantRefused(t, "m_0", next(w.other, keep), lock.ErrNotSigned) })
	t.Run("another head than it makes", func(t *testing.T) {
		p := next(w.key, keep)
		p.Head[0] ^= 1
		w.wantRefused(t, "m_0", p, lock.ErrHead)
	})
	t.Run("a head the copy has not got, and no Change", func(t *testing.T) {
		w.wantRefused(t, "m_0", store.LockPart{LockID: l.ID, Head: [32]byte{1}}, lock.ErrHead)
	})
	t.Run("a sound Change with an unsound one after it", func(t *testing.T) {
		p := next(w.key, keep)
		p.Changes = append(p.Changes, raw(t, stranger.Sign([]byte("anything"))))
		w.wantRefused(t, "m_0", p, lock.ErrKind)
	})
	t.Run("one before it is missing", func(t *testing.T) {
		ahead := *l
		ahead.Change(w.key, keep)
		w.wantRefused(t, "m_0", part(t, &ahead, ahead.Change(w.key, keep)), lock.ErrHead)
	})
	t.Run("out of sequence", func(t *testing.T) {
		w.wantRefused(t, "m_0", part(t, l, l.Next(w.key, func(t *lock.Trust) { t.Seq++ })), lock.ErrSequence)
	})

	fresh := w.newLock(owner)
	for name, c := range map[string]struct {
		bend func(*store.LockPart)
		want error
	}{
		"no first statement":              {func(p *store.LockPart) { p.First = nil }, lock.ErrNoState},
		"no genesis":                      {func(p *store.LockPart) { p.Genesis = nil }, lock.ErrGenesis},
		"another lock's genesis":          {func(p *store.LockPart) { p.Genesis = l.Genesis }, lock.ErrGenesis},
		"under another lock's ID":         {func(p *store.LockPart) { p.LockID = [32]byte{7} }, lock.ErrOtherLock},
		"a first statement cut short":     {func(p *store.LockPart) { p.First = p.First[:len(p.First)-1] }, lock.ErrEncoding},
		"a first statement by a stranger": {func(p *store.LockPart) { p.First = raw(t, stranger.Sign(fresh.First.Statement)) }, lock.ErrNotSigned},
	} {
		t.Run(name, func(t *testing.T) {
			p := whole(t, fresh)
			c.bend(&p)
			w.wantRefused(t, "m_1", p, c.want)
		})
	}
	w.mustAdd(t, "m_1", whole(t, fresh))

	fresh.Change(w.key, locktest.TurnOff)
	w.mustAdd(t, "m_2", whole(t, w.lock))
	t.Run("a Change after the one that turned Lock off", func(t *testing.T) {
		off := whole(t, fresh)
		off.Changes = append(off.Changes, raw(t, fresh.Next(w.key, keep)))
		w.wantRefused(t, "m_1", off, lock.ErrNotLocked)
	})
}

func TestLockCopyTakesOnlyFromTheOwnersMachines(t *testing.T) {
	w := newLockWorld(t)
	w.mustAdd(t, "m_0", whole(t, w.lock))
	change := w.lock.Change(w.key, locktest.NewEpoch)

	w.wantRefused(t, "m_bob", whole(t, w.lock), lock.ErrOtherAccount)
	w.wantRefused(t, "m_bob", part(t, w.lock, change), lock.ErrNoState)
	w.wantRefused(t, "m_1", whole(t, w.newLock(bob)), lock.ErrOtherAccount)
	w.wantRefused(t, "m_none", whole(t, w.lock), store.ErrNotFound)
	w.remove(t, "m_1")
	w.wantRefused(t, "m_1", whole(t, w.lock), store.ErrNotFound)

	before := w.stored(t)
	if err := w.db.AddLockPart(context.Background(), "m_2", "elsewhere.test", whole(t, w.newLock(owner))); !errors.Is(err, lock.ErrRPID) {
		t.Fatalf("a lock made for another host: %v", err)
	}
	if !reflect.DeepEqual(w.stored(t), before) {
		t.Fatal("a refused lock changed what is stored")
	}

	defer store.RaceLock(func() { w.remove(t, "m_2") })()
	if err := w.add("m_2", whole(t, w.lock)); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a machine removed meanwhile: %v", err)
	}
	w.wantPlaces(t, map[string]int64{"m_0": 1})
	w.mustAdd(t, "m_0", part(t, w.lock, change))
	w.wantKept(t, w.lock)
}

// Two Changes for one state: the branch that came first is the only one, whichever way the other comes.
func TestLockCopyHasOneHistory(t *testing.T) {
	w := newLockWorld(t)
	l := w.lock
	w.mustAdd(t, "m_0", whole(t, l))
	w.mustAdd(t, "m_1", whole(t, l))
	rival := *l
	rival.Change(w.other, locktest.NewEpoch)
	mine := l.Change(w.key, locktest.NewEpoch)
	w.mustAdd(t, "m_0", part(t, l, mine))

	w.wantRefused(t, "m_1", part(t, &rival, rival.Changes...), store.ErrLockFork)
	w.wantRefused(t, "m_1", whole(t, &rival), store.ErrLockFork)
	after := rival.Change(w.other, locktest.NewEpoch)
	w.wantRefused(t, "m_1", whole(t, &rival), store.ErrLockFork)
	w.wantRefused(t, "m_1", part(t, &rival, after), lock.ErrHead)
	another := whole(t, l)
	another.First = raw(t, w.newLock(owner).First)
	w.wantRefused(t, "m_1", another, store.ErrLockFork)
	if _, err := w.db.SQL().Exec(`INSERT INTO lock_statements (owner_user_id, lock_id, seq, signed, head, locked)
		SELECT owner_user_id, lock_id, seq, x'00', zeroblob(32), 1 FROM lock_statements WHERE seq = 2`); err == nil {
		t.Error("the table took a second statement in one place")
	}
	w.wantKept(t, l)
	w.wantPlaces(t, map[string]int64{"m_0": 2, "m_1": 1})
}

// A shorter part that was kept while a longer one is checked would have the longer one checked again.
func TestLockPartsOfAnAccountTakeTurns(t *testing.T) {
	w := newLockWorld(t)
	l := w.lock
	bobs := w.newLock(bob)
	w.mustAdd(t, "m_0", whole(t, l))
	first := l.Change(w.key, locktest.NewEpoch)
	short := part(t, l, first)
	long := part(t, l, first, l.Change(w.key, locktest.NewEpoch))
	long.Head = l.Head()

	defer store.SetLockTurnWait(20 * time.Millisecond)()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	checks := 0
	restore := store.LockChecked(func() {
		checks++
		if checks > 1 {
			return
		}
		if err := w.db.AddLockPart(ctx, "m_1", locktest.RPID, short); !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
			t.Errorf("a part beside another of its account: %v", err)
		}
		if err := w.db.AddLockPart(ctx, "m_bob", locktest.RPID, whole(t, bobs)); err != nil {
			t.Errorf("another account's part: %v", err)
		}
	})
	w.mustAdd(t, "m_0", long)
	restore()
	if checks != 2 {
		t.Errorf("%d checks of a lock for two parts that were kept", checks)
	}
	w.mustAdd(t, "m_1", short)
	w.wantKept(t, l)
	w.wantPlaces(t, map[string]int64{"m_0": 3, "m_1": 2, "m_bob": 1})
}

func TestLockCopyJudgesAgainWhatADeletionOvertook(t *testing.T) {
	w := newLockWorld(t)
	l := w.lock
	w.mustAdd(t, "m_0", whole(t, l))
	w.mustAdd(t, "m_1", whole(t, l))
	last := l.Change(w.key, locktest.NewEpoch)
	restore := store.RaceLock(func() { w.remove(t, "m_0"); w.leave(t, "m_1") })
	err := w.add("m_1", part(t, l, last))
	restore()
	if !errors.Is(err, lock.ErrNoState) {
		t.Fatalf("a Change for a copy that is gone: %v", err)
	}
	w.wantNothing(t)
}

func TestLockCopyIsBounded(t *testing.T) {
	w := newLockWorld(t)
	keys := make([]*locktest.Passkey, lock.MaxPasskeys)
	for i := range keys {
		keys[i] = locktest.NewLongPasskey()
	}
	l := locktest.New(owner, keys[0], locktest.NewBrowser(), w.now, time.Hour, keys[1:]...)
	fits, size := l.Head(), len(l.Genesis)+len(raw(t, l.First))
	for size <= store.MaxLockCopy {
		fits = l.Head()
		size += len(raw(t, l.Change(keys[0], locktest.NewEpoch)))
	}
	over := len(l.Changes) - 1
	w.wantRefused(t, "m_0", whole(t, l), store.ErrLockFull)
	p := whole(t, l)
	p.Changes, p.Head = p.Changes[:over], fits
	w.mustAdd(t, "m_0", p)
	w.wantRefused(t, "m_1", part(t, l, l.Changes[over]), store.ErrLockFull)
}

func TestLockCopyGoesOnceEveryMachineHasTheOff(t *testing.T) {
	w := newLockWorld(t)
	l := w.lock
	for _, m := range []string{"m_0", "m_1", "m_2"} {
		w.mustAdd(t, m, whole(t, l))
	}
	off := l.Change(w.key, locktest.TurnOff)
	w.mustAdd(t, "m_0", part(t, l, off))
	w.mustAdd(t, "m_1", store.LockPart{LockID: l.ID, Head: l.Head()})
	w.wantKept(t, l)
	w.mustAdd(t, "m_2", part(t, l, off))
	w.wantNothing(t)

	w.mustAdd(t, "m_0", whole(t, l))
	w.wantNothing(t)
}

// The machine on the other branch never takes this off: it is the owner who removes it.
func TestLockCopyWaitsForAMachineOnAnotherBranch(t *testing.T) {
	w := newLockWorld(t)
	l := w.lock
	w.mustAdd(t, "m_0", whole(t, l))
	w.mustAdd(t, "m_1", whole(t, l))
	rival := *l
	theirs := rival.Change(w.other, locktest.NewEpoch)
	w.mustAdd(t, "m_0", part(t, l, l.Change(w.key, locktest.TurnOff)))
	w.wantRefused(t, "m_1", part(t, &rival, theirs), store.ErrLockFork)
	w.wantKept(t, l)
	w.remove(t, "m_1")
	w.wantNothing(t)
}

func TestLockCopyGoesWithItsLastMachine(t *testing.T) {
	for name, gone := range map[string]func(*lockWorld, *testing.T, string){
		"removed":            (*lockWorld).remove,
		"turned off by hand": (*lockWorld).leave,
		"on another lock": func(w *lockWorld, t *testing.T, m string) {
			w.mustAdd(t, m, whole(t, w.newLock(owner)))
		},
	} {
		t.Run(name, func(t *testing.T) {
			w := newLockWorld(t)
			w.mustAdd(t, "m_0", whole(t, w.lock))
			w.mustAdd(t, "m_1", whole(t, w.lock))
			gone(w, t, "m_2")
			gone(w, t, "m_0")
			w.wantKept(t, w.lock)
			gone(w, t, "m_1")
			if got := w.kept(t, w.lock); len(got) != 0 {
				t.Fatalf("%d statements kept for no machine", len(got))
			}
		})
	}
}

func TestLockCopyGoesWithTheAccount(t *testing.T) {
	w := newLockWorld(t)
	w.mustAdd(t, "m_0", whole(t, w.lock))
	w.mustAdd(t, "m_bob", whole(t, w.newLock(bob)))
	for _, q := range []string{
		`DELETE FROM machine_keys WHERE machine_id = 'm_bob'`, `DELETE FROM machines WHERE id = 'm_bob'`,
		`DELETE FROM enrollments WHERE id = 'e_bob'`,
		`DELETE FROM user_identities WHERE user_id = 'u_bob'`, `DELETE FROM memberships WHERE user_id = 'u_bob'`,
		`DELETE FROM tenants WHERE personal_of = 'u_bob'`, `DELETE FROM users WHERE id = 'u_bob'`,
	} {
		if _, err := w.db.SQL().Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	w.wantKept(t, w.lock)
	if s := w.stored(t); len(s[0]) != 1 || len(s[1]) != 1 {
		t.Fatalf("left: %d statements, machines %v", len(s[0]), s[1])
	}
}

// The tables hold the bounds too, whatever wrote to them.
func TestLockTablesRefuse(t *testing.T) {
	w := newLockWorld(t)
	w.lock.Change(w.key, locktest.NewEpoch)
	w.mustAdd(t, "m_0", whole(t, w.lock))
	for name, q := range map[string]string{
		"a lock ID of another size":   `UPDATE lock_statements SET lock_id = zeroblob(31) WHERE seq = 1`,
		"a head of another size":      `UPDATE lock_statements SET head = zeroblob(33)`,
		"a first one without genesis": `UPDATE lock_statements SET genesis = NULL WHERE seq = 1`,
		"a genesis on a later one":    `UPDATE lock_statements SET genesis = zeroblob(129) WHERE seq = 2`,
		"a machine at no statement":   `UPDATE lock_machines SET seq = 3`,
		"a machine of nobody's":       `INSERT INTO lock_machines SELECT 'm_none', owner_user_id, lock_id, seq FROM lock_machines`,
	} {
		if _, err := w.db.SQL().Exec(q); err == nil {
			t.Errorf("the table took %s", name)
		}
	}
}

func (w *lockWorld) stand(t *testing.T, machine string, l *locktest.Lock, seq int, head [32]byte) store.LockPoint {
	t.Helper()
	at, err := w.db.StandOnLock(context.Background(), machine, l.ID, seq, head)
	if err != nil {
		t.Fatal(err)
	}
	return at
}

func TestLockPlaceIsWhereTheCopyHasTheState(t *testing.T) {
	w := newLockWorld(t)
	l := w.lock
	one := l.Head()
	if at := w.stand(t, "m_0", l, 1, one); at != (store.LockPoint{}) {
		t.Fatalf("no copy: %+v", at)
	}
	l.Change(w.key, locktest.NewEpoch)
	two := l.Head()
	w.mustAdd(t, "m_0", whole(t, l))
	if at := w.stand(t, "m_1", l, 1, one); at != (store.LockPoint{Seq: 2, Head: two, Has: true}) {
		t.Fatalf("behind: %+v", at)
	}
	w.wantPlaces(t, map[string]int64{"m_0": 2, "m_1": 1})
	for name, seq := range map[string]int{"another place": 1, "past the end": 3} {
		if at := w.stand(t, "m_1", l, seq, two); at.Has {
			t.Errorf("%s: %+v", name, at)
		}
	}
	w.wantPlaces(t, map[string]int64{"m_0": 2, "m_1": 1})
	// A machine put back from an old copy is behind again.
	w.stand(t, "m_0", l, 1, one)
	w.wantPlaces(t, map[string]int64{"m_0": 1, "m_1": 1})
	w.leave(t, "m_1")
	w.stand(t, "m_0", w.newLock(owner), 1, one)
	w.wantNothing(t)
}

func TestLockCopyIsReadByTheOwnersActiveMachinesAlone(t *testing.T) {
	w := newLockWorld(t)
	l := w.lock
	head := l.Head()
	w.mustAdd(t, "m_0", whole(t, l))
	w.remove(t, "m_1")
	for m, want := range map[string]int{"m_0": 1, "m_1": 0, "m_bob": 0, "m_none": 0} {
		at, err := w.db.LockPoint(context.Background(), m, l.ID, 1, head)
		if err != nil || at.Seq != want || at.Has != (want > 0) {
			t.Errorf("%s compares: %+v %v", m, at, err)
		}
		got, err := w.db.LockAfter(context.Background(), m, l.ID, 0)
		if err != nil || len(got) != want {
			t.Errorf("%s reads %d statements, %v", m, len(got), err)
		}
	}
	if _, err := w.db.StandOnLock(context.Background(), "m_1", l.ID, 1, head); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a removed machine takes a place: %v", err)
	}
	w.wantPlaces(t, map[string]int64{"m_0": 1})
}

func TestLockPartIsMeasuredBeforeItIsRead(t *testing.T) {
	w := newLockWorld(t)
	p := whole(t, w.lock)
	p.Changes = [][]byte{make([]byte, store.MaxLockCopy)}
	w.wantRefused(t, "m_0", p, store.ErrLockFull)
}
