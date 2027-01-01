// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

func machinesOf(ids ...string) (out []lock.RosterMachine) {
	for _, id := range ids {
		out = append(out, lock.RosterMachine{ID: id, KeyVersion: 1, KeyAlg: protocol.KeyAlgEd25519, KeyID: protocol.KeyID{1}})
	}
	return out
}

func (w *lockWorld) addRoster(t *testing.T, machine string, l *locktest.Lock, s lock.Signed) error {
	t.Helper()
	return w.db.AddRoster(context.Background(), machine, locktest.RPID, l.ID, raw(t, s))
}

func (w *lockWorld) mustAddRoster(t *testing.T, machine string, s lock.Signed) {
	t.Helper()
	if err := w.addRoster(t, machine, w.lock, s); err != nil {
		t.Fatalf("%s: %v", machine, err)
	}
}

func (w *lockWorld) roster(t *testing.T, machine string) store.LockRoster {
	t.Helper()
	r, err := w.db.LockRoster(context.Background(), machine, w.lock.ID)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func (w *lockWorld) keepsRoster(t *testing.T, what string, s lock.Signed, state int, lapsed bool) {
	t.Helper()
	list, err := lock.DecodeRoster(s.Statement)
	if err != nil {
		t.Fatal(err)
	}
	head, err := list.Head()
	if err != nil {
		t.Fatal(err)
	}
	if got, want := w.roster(t, "m_2"), (store.LockRoster{Seq: list.Seq, Head: head, Signed: raw(t, s), StateSeq: state, Lapsed: lapsed}); !reflect.DeepEqual(got, want) {
		t.Fatalf("%s: kept %+v, want %+v", what, got, want)
	}
}

func (w *lockWorld) keepsNoRoster(t *testing.T, what string) {
	t.Helper()
	if _, rows := dump(t, w.db.SQL(), `SELECT * FROM lock_rosters`); len(rows) != 0 {
		t.Fatalf("%s: %d kept", what, len(rows))
	}
}

func TestTheRosterKeptIsTheNewestThatVerifies(t *testing.T) {
	w := newLockWorld(t)
	l := w.lock
	four := l.Roster(w.key, 4, machinesOf("m_0", "m_1")...)
	if err := w.addRoster(t, "m_0", l, four); !errors.Is(err, lock.ErrNoState) {
		t.Fatalf("for a lock nobody handed over: %v", err)
	}
	w.mustAdd(t, "m_0", whole(t, l))
	w.keepsNoRoster(t, "a new lock")
	w.mustAddRoster(t, "m_0", four)
	w.keepsRoster(t, "the first", four, 1, false)

	off := *w.newLock(owner)
	elsewhere := *l
	elsewhere.Account = bob
	tomorrow := *l
	tomorrow.Changes = nil
	tomorrow.Change(w.key, locktest.NewEpoch)
	for what, c := range map[string]struct {
		s    lock.Signed
		want error
	}{
		"an older one":                 {l.Roster(w.key, 3, machinesOf("m_0")...), lock.ErrSequence},
		"another with its number":      {l.Roster(w.key, 4, machinesOf("m_0")...), lock.ErrFork},
		"by a passkey not in the set":  {l.Roster(locktest.NewPasskey(), 5, machinesOf("m_0")...), lock.ErrNotSigned},
		"by another key under its ID":  {l.Roster(w.key.Impostor(), 5, machinesOf("m_0")...), lock.ErrNotSigned},
		"another lock's":               {off.Roster(w.key, 5, machinesOf("m_0")...), lock.ErrOtherLock},
		"another account's":            {elsewhere.Roster(w.key, 5, machinesOf("m_0")...), lock.ErrOtherAccount},
		"of an epoch nobody knows yet": {tomorrow.Roster(w.key, 5, machinesOf("m_0")...), lock.ErrEpoch},
		"no roster":                    {w.key.Sign([]byte("anything")), lock.ErrKind},
	} {
		if err := w.addRoster(t, "m_0", l, c.s); !errors.Is(err, c.want) {
			t.Errorf("%s: %v, want %v", what, err, c.want)
		}
		w.keepsRoster(t, what, four, 1, false)
	}
	w.mustAddRoster(t, "m_1", w.other.Sign(four.Statement))
	w.keepsRoster(t, "the same list, signed by another", four, 1, false)
	nine := l.Roster(w.other, 9, machinesOf("m_0")...)
	w.mustAddRoster(t, "m_1", nine)
	w.keepsRoster(t, "a later one", nine, 1, false)
	none := l.Roster(w.key, 10)
	w.mustAddRoster(t, "m_1", none)
	w.keepsRoster(t, "one with nobody in it", none, 1, false)
}

func TestARosterIsTheOwnersActiveMachinesAlone(t *testing.T) {
	w := newLockWorld(t)
	w.mustAdd(t, "m_0", whole(t, w.lock))
	one := w.lock.Roster(w.key, 1, machinesOf("m_0")...)
	w.remove(t, "m_1")
	for machine, want := range map[string]error{"m_bob": lock.ErrNoState, "m_1": store.ErrNotFound, "m_none": store.ErrNotFound} {
		if err := w.addRoster(t, machine, w.lock, one); !errors.Is(err, want) {
			t.Errorf("%s hands one over: %v, want %v", machine, err, want)
		}
	}
	restore := store.RaceLock(func() { w.remove(t, "m_2") })
	err := w.addRoster(t, "m_2", w.lock, one)
	restore()
	if !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a machine removed meanwhile: %v", err)
	}
	w.keepsNoRoster(t, "from none of them")
	w.mustAddRoster(t, "m_0", one)
	if w.roster(t, "m_0").Seq != 1 {
		t.Error("not read by the owner's machine")
	}
	for _, machine := range []string{"m_bob", "m_1", "m_none"} {
		if r := w.roster(t, machine); r.Seq != 0 || r.Signed != nil {
			t.Errorf("%s reads %+v", machine, r)
		}
	}
}

func TestTheRosterGoesWithItsEpochAndItsLock(t *testing.T) {
	for what, end := range map[string]func(w *lockWorld, t *testing.T){
		"a new epoch": func(w *lockWorld, t *testing.T) {
			w.mustAdd(t, "m_0", part(t, w.lock, w.lock.Change(w.key, locktest.Remove(1))))
			// The highest number there is held nothing up.
			one := w.lock.Roster(w.key, 1, machinesOf("m_0")...)
			w.mustAddRoster(t, "m_0", one)
			w.keepsRoster(t, "the first of the epoch", one, 3, false)
			w.mustAdd(t, "m_0", part(t, w.lock, w.lock.Change(w.key, locktest.NewEpoch)))
		},
		"off": func(w *lockWorld, t *testing.T) {
			w.mustAdd(t, "m_1", store.LockPart{LockID: w.lock.ID, Head: w.lock.Head()})
			w.mustAdd(t, "m_0", part(t, w.lock, w.lock.Change(w.key, locktest.TurnOff)))
		},
		"its last machine": func(w *lockWorld, t *testing.T) { w.leave(t, "m_0") },
	} {
		t.Run(what, func(t *testing.T) {
			w := newLockWorld(t)
			w.mustAdd(t, "m_0", whole(t, w.lock))
			last := w.lock.Roster(w.other, 1<<32-1, machinesOf("m_0")...)
			w.mustAddRoster(t, "m_0", last)
			w.mustAdd(t, "m_0", part(t, w.lock, w.lock.Change(w.key, locktest.Add(locktest.NewPasskey()))))
			w.keepsRoster(t, "in the same epoch", last, 1, false)
			end(w, t)
			w.keepsNoRoster(t, what)
		})
	}
}

// A Change took the origin away that it was signed at: it counts for nothing, and its number still does.
func TestALapsedRosterKeepsItsPlace(t *testing.T) {
	const other = "https://lem.app.lem.test"
	origins := func(o ...string) func(*lock.Trust) { return func(t *lock.Trust) { t.Origins = o } }
	w := newLockWorld(t)
	l := w.lock
	l.Change(w.key, origins(locktest.Origin, other))
	w.mustAdd(t, "m_0", whole(t, l))
	four := w.other.SignAt(other, l.Roster(w.other, 4, machinesOf("m_0")...).Statement)
	w.mustAddRoster(t, "m_0", four)
	w.mustAdd(t, "m_0", part(t, l, l.Change(w.key, origins(locktest.Origin))))
	w.keepsRoster(t, "lapsed", four, 2, true)
	for n, want := range map[uint32]error{3: lock.ErrSequence, 4: lock.ErrFork} {
		if err := w.addRoster(t, "m_0", l, l.Roster(w.key, n, machinesOf("m_1")...)); !errors.Is(err, want) {
			t.Errorf("another, number %d: %v, want %v", n, err, want)
		}
	}
	if err := w.addRoster(t, "m_0", l, four); !errors.Is(err, lock.ErrOrigin) {
		t.Errorf("as it was signed: %v", err)
	}
	w.keepsRoster(t, "still lapsed", four, 2, true)
	again := w.key.Sign(four.Statement)
	w.mustAddRoster(t, "m_0", again)
	w.keepsRoster(t, "signed again", again, 3, false)
}

func TestARosterIsJudgedAgainstTheChainItIsKeptBeside(t *testing.T) {
	w := newLockWorld(t)
	l := w.lock
	w.mustAdd(t, "m_0", whole(t, l))
	w.mustAdd(t, "m_1", whole(t, l))
	old := l.Roster(w.other, 1, machinesOf("m_0")...)
	removal := l.Change(w.key, locktest.Remove(1))
	defer store.RaceLock(func() {
		head := l.Head()
		if _, err := w.db.SQL().Exec(`INSERT INTO lock_statements (owner_user_id, lock_id, seq, signed, head, locked) VALUES (?, ?, 2, ?, ?, 1)`,
			owner, l.ID[:], raw(t, removal), head[:]); err != nil {
			t.Error(err)
		}
	})()
	if err := w.addRoster(t, "m_1", l, old); !errors.Is(err, lock.ErrNotSigned) {
		t.Fatalf("by a passkey that was removed meanwhile: %v", err)
	}
	w.keepsNoRoster(t, "after it")
}

func TestTheRosterTableRefuses(t *testing.T) {
	w := newLockWorld(t)
	w.mustAdd(t, "m_0", whole(t, w.lock))
	w.mustAddRoster(t, "m_0", w.lock.Roster(w.key, 1, machinesOf("m_0")...))
	for what, q := range map[string]string{
		"a second list of one lock":  `INSERT INTO lock_rosters SELECT owner_user_id, lock_id, state_seq, 2, head, signed, 0 FROM lock_rosters`,
		"a list of a state it lacks": `UPDATE lock_rosters SET state_seq = 2`,
		"a list with no number":      `UPDATE lock_rosters SET seq = 0`,
		"a head of another size":     `UPDATE lock_rosters SET head = zeroblob(31)`,
	} {
		if _, err := w.db.SQL().Exec(q); err == nil {
			t.Errorf("the table took %s", what)
		}
	}
}

// It adds an empty table: nothing there is read, written or held up, and the version before goes on beside it.
func TestMigration26TouchesNothingThatIsThere(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "cp.db")
	old := at24(t, path)
	steps := store.Migrations()
	if len(steps) < 26 || steps[25].Version != 26 {
		t.Fatalf("migration 26 missing: %d steps", len(steps))
	}
	if err := store.Migrate(ctx, old, steps[:25]); err != nil {
		t.Fatal(err)
	}
	key := locktest.NewPasskey()
	l := locktest.New("u_1", key, locktest.NewBrowser(), time.Unix(1000, 0), time.Hour)
	head := l.Head()
	for _, q := range []string{
		`INSERT INTO lock_statements (owner_user_id, lock_id, seq, genesis, signed, head, locked) VALUES ('u_1', ?1, 1, ?2, ?3, ?4, 1)`,
		`INSERT INTO lock_machines (machine_id, owner_user_id, lock_id, seq) SELECT 'm_0', 'u_1', ?1, 1 WHERE ?2 || ?3 || ?4 IS NOT NULL`,
	} {
		if _, err := old.Exec(q, l.ID[:], l.Genesis, raw(t, l.First), head[:]); err != nil {
			t.Fatal(err)
		}
	}
	_, names := dump(t, old, `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%migrations%' ORDER BY 1`)
	contents := func() map[string][][]any {
		all := map[string][][]any{}
		for _, n := range names {
			_, all[n[0].(string)] = dump(t, old, `SELECT * FROM `+n[0].(string)+` ORDER BY 1, 2`)
		}
		return all
	}
	before := contents()
	if len(before["machines"]) == 0 || len(before["lock_statements"]) == 0 {
		t.Fatal("nothing there to keep")
	}
	db := open(t, path)
	if after := contents(); !reflect.DeepEqual(after, before) {
		t.Error("migration 26 changed what was there")
	}
	if _, rows := dump(t, db.SQL(), `SELECT * FROM lock_rosters`); len(rows) != 0 {
		t.Errorf("rows in a new table: %v", rows)
	}
	one := l.Roster(key, 1, machinesOf("m_0")...)
	if err := db.AddRoster(ctx, "m_0", locktest.RPID, l.ID, raw(t, one)); err != nil {
		t.Fatal(err)
	}
	// The version before drops a lock without a word of the roster.
	for _, q := range []string{`DELETE FROM lock_machines`, `DELETE FROM lock_statements`} {
		if _, err := old.Exec(q); err != nil {
			t.Fatalf("the version before: %v", err)
		}
	}
	if _, rows := dump(t, db.SQL(), `SELECT * FROM lock_rosters`); len(rows) != 0 {
		t.Error("a list outlived its lock")
	}
	if _, fk := dump(t, db.SQL(), `PRAGMA foreign_key_check`); len(fk) != 0 {
		t.Errorf("foreign keys: %v", fk)
	}
}
