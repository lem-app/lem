// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"testing"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
)

func ownersNames(w *shareWorld) store.SealedOwner {
	return store.SealedOwner{TenantID: w.tenant, UserID: owner}
}

func keyN(n byte) store.SealedKey {
	return store.SealedKey{Generation: uint32(n), ID: [16]byte{n, 0xee, n}}
}

// A document of revision base+1 as it is stored, or made against base as it is written.
func doc(rev int64, k store.SealedKey, text string) *store.SealedDoc {
	b := make([]byte, 4096)
	copy(b[copy(b, k.ID[:]):], text)
	return &store.SealedDoc{Revision: rev, Blob: b}
}

func wrapsFor(k store.SealedKey, machines ...string) []store.SealedWrap {
	var out []store.SealedWrap
	for _, m := range machines {
		out = append(out, store.SealedWrap{MachineID: m, Wrap: fmt.Appendf(nil, "key %d for %s", k.Generation, m)})
	}
	return out
}

func namesWrite(base int64, k store.SealedKey, text string, machines ...string) store.Sealed {
	return store.Sealed{Key: k, Names: doc(base, k, text), Wraps: wrapsFor(k, machines...)}
}

func (w *shareWorld) wantSealed(t *testing.T, o store.SealedOwner, want store.Sealed) {
	t.Helper()
	if got, err := w.db.Sealed(context.Background(), o); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("stored for %v: %s %v, want %s", o, show(got), err, show(want))
	}
}

func show(s store.Sealed) string {
	one := func(d *store.SealedDoc) string {
		if d == nil {
			return "none"
		}
		return fmt.Sprintf("%d of %q", d.Revision, d.Blob[:min(len(d.Blob), 40)])
	}
	return fmt.Sprintf("{key %d %x, names %s, workspace %s, wraps %q}", s.Key.Generation, s.Key.ID, one(s.Names), one(s.Workspace), s.Wraps)
}

func (w *shareWorld) putSealed(t *testing.T, o store.SealedOwner, next, want store.Sealed) {
	t.Helper()
	cur, stored, err := w.db.PutSealed(context.Background(), o, next, w.now)
	if err != nil || !stored || !reflect.DeepEqual(cur, want) {
		t.Fatalf("write %s: %s stored=%v %v, want %s", show(next), show(cur), stored, err, show(want))
	}
	w.wantSealed(t, o, want)
}

// Not stored, and told what is, which is what was.
func (w *shareWorld) refuseSealed(t *testing.T, o store.SealedOwner, why string, next, want store.Sealed) {
	t.Helper()
	cur, stored, err := w.db.PutSealed(context.Background(), o, next, w.now)
	if err != nil || stored || !reflect.DeepEqual(cur, want) {
		t.Fatalf("%s: %s stored=%v %v, want %s", why, show(cur), stored, err, show(want))
	}
	w.wantSealed(t, o, want)
}

func TestSealedCompareAndSet(t *testing.T) {
	w := newShareWorld(t)
	o, k := ownersNames(w), keyN(1)
	w.wantSealed(t, o, store.Sealed{})
	w.refuseSealed(t, o, "a revision of names, over none", namesWrite(2, k, "x"), store.Sealed{})
	is := store.Sealed{Key: k, Names: doc(1, k, "one"), Wraps: wrapsFor(k, "m_0", "m_1")}
	w.putSealed(t, o, namesWrite(0, k, "one", "m_0", "m_1"), is)
	is = store.Sealed{Key: k, Names: doc(2, k, "two"), Wraps: wrapsFor(k, "m_1")}
	w.putSealed(t, o, namesWrite(1, k, "two", "m_1"), is)
	for _, base := range []int64{0, 1, 3, 1<<53 - 1} {
		w.refuseSealed(t, o, fmt.Sprintf("names over %d", base), namesWrite(base, k, "stale", "m_0"), is)
	}
	// The layout is counted apart, and a write of one leaves the other as it is.
	w.refuseSealed(t, o, "the revision of the names for the layout", store.Sealed{Workspace: doc(2, k, "layout")}, is)
	is.Workspace = doc(1, k, "layout")
	w.putSealed(t, o, store.Sealed{Workspace: doc(0, k, "layout")}, is)
	is.Names, is.Wraps = doc(3, k, "three"), wrapsFor(k, "m_0")
	w.putSealed(t, o, namesWrite(2, k, "three", "m_0"), is)
	// Both or neither, whichever of the two is stale.
	for name, base := range map[string][2]int64{"stale names": {2, 1}, "a stale layout": {3, 0}} {
		both := namesWrite(base[0], k, "both", "m_0")
		both.Workspace = doc(base[1], k, "both")
		w.refuseSealed(t, o, name, both, is)
	}
	both := namesWrite(3, k, "both", "m_0")
	both.Workspace = doc(1, k, "both")
	w.putSealed(t, o, both, store.Sealed{Key: k, Names: doc(4, k, "both"), Workspace: doc(2, k, "both"), Wraps: wrapsFor(k, "m_0")})
}

// No document is ever stored under a key other than the one the wraps give: nobody could open it.
func TestSealedDocumentsShareOneKey(t *testing.T) {
	w := newShareWorld(t)
	o, k1, k2 := ownersNames(w), keyN(1), keyN(2)
	w.refuseSealed(t, o, "a layout before there is a key", store.Sealed{Workspace: doc(0, k1, "layout")}, store.Sealed{})
	is := store.Sealed{Key: k1, Names: doc(1, k1, "names"), Wraps: wrapsFor(k1, "m_0")}
	w.putSealed(t, o, namesWrite(0, k1, "names", "m_0"), is)
	// Of two first browsers, the one that lost: its layout is under a key that was not kept.
	loser := store.SealedKey{Generation: 1, ID: [16]byte{9}}
	w.refuseSealed(t, o, "the losing browser's layout", store.Sealed{Workspace: doc(0, loser, "layout")}, is)
	is.Workspace = doc(1, k1, "layout")
	w.putSealed(t, o, store.Sealed{Workspace: doc(0, k1, "layout")}, is)

	replace := func(k store.SealedKey) store.Sealed {
		next := namesWrite(1, k, "new names", "m_1")
		next.Workspace = doc(1, k, "new layout")
		return next
	}
	w.refuseSealed(t, o, "a new key without the layout", namesWrite(1, k2, "new names", "m_1"), is)
	w.refuseSealed(t, o, "another key of the same generation", replace(loser), is)
	w.refuseSealed(t, o, "the same key of a later generation", replace(store.SealedKey{Generation: 2, ID: k1.ID}), is)
	stale := replace(k2)
	stale.Workspace.Revision = 0
	w.refuseSealed(t, o, "a new key over a stale layout", stale, is)
	mixed := replace(k2)
	mixed.Workspace = doc(1, k1, "old layout")
	w.refuseSealed(t, o, "a new key with the layout under the old one", mixed, is)

	is = store.Sealed{Key: k2, Names: doc(2, k2, "new names"), Workspace: doc(2, k2, "new layout"), Wraps: wrapsFor(k2, "m_1"),
		Replaced: []uint32{1}}
	w.putSealed(t, o, replace(k2), is)
	back := namesWrite(2, k1, "names", "m_0")
	back.Workspace = doc(2, k1, "layout")
	w.refuseSealed(t, o, "back to the replaced key", back, is)
	w.refuseSealed(t, o, "a layout under the replaced key", store.Sealed{Workspace: doc(2, k1, "layout")}, is)
}

// A browser that no machine answers, or whose wraps do not open, starts over. What it could not open
// is kept for the machine that comes back.
func TestSealedReplacedIsKept(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	o := ownersNames(w)
	replaced := func(generation uint32, want store.Sealed) {
		t.Helper()
		got, err := w.db.SealedReplaced(ctx, o, generation)
		if want.Names == nil && !errors.Is(err, store.ErrNotFound) || want.Names != nil && (err != nil || !reflect.DeepEqual(got, want)) {
			t.Fatalf("replaced %d: %s %v, want %s", generation, show(got), err, show(want))
		}
	}
	put := func(n byte, machines []string, kept ...uint32) store.Sealed {
		t.Helper()
		next := namesWrite(int64(n)-1, keyN(n), "names", machines...)
		next.Workspace = doc(int64(n)-1, keyN(n), "layout")
		is := store.Sealed{Key: keyN(n), Names: doc(int64(n), keyN(n), "names"), Workspace: doc(int64(n), keyN(n), "layout"),
			Wraps: wrapsFor(keyN(n), machines...), Replaced: kept}
		w.putSealed(t, o, next, is)
		is.Replaced = nil // of the current set only
		return is
	}
	one := put(1, []string{"m_0", "m_1"})
	replaced(1, store.Sealed{}) // the current one is not a replaced one
	two := put(2, []string{"m_1"}, 1)
	three := put(3, []string{"m_2"}, 1, 2)
	replaced(1, one)
	replaced(2, two)
	replaced(0, store.Sealed{})
	replaced(4, store.Sealed{})
	for name, other := range map[string]store.SealedOwner{"another user": {TenantID: "t_bob", UserID: bob},
		"another user in the tenant": {TenantID: w.tenant, UserID: bob}, "another tenant": {TenantID: "t_bob", UserID: owner}} {
		if got, err := w.db.SealedReplaced(ctx, other, 1); !errors.Is(err, store.ErrNotFound) || got.Names != nil || got.Wraps != nil {
			t.Fatalf("%s read a replaced key's: %s %v", name, show(got), err)
		}
		if err := w.db.DropSealedReplaced(ctx, other, 1); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("%s discarded a replaced key: %v", name, err)
		}
		w.wantSealed(t, other, store.Sealed{}) // nor are they told which there are
	}
	replaced(1, one)

	// A removed machine's wrap goes from every set. The sets stay, with no wrap at all too: a browser
	// that kept the key may be the last that opens one.
	if _, err := w.db.RevokeMachine(ctx, "m_1", w.now, audit.Event{Type: audit.MachineRevoked, ActorID: owner}); err != nil {
		t.Fatal(err)
	}
	one.Wraps, one.Names = wrapsFor(keyN(1), "m_0"), doc(2, keyN(1), "names")
	replaced(1, one)
	two.Wraps, two.Names = nil, doc(3, keyN(2), "names")
	replaced(2, two)
	three.Replaced = []uint32{1, 2}
	w.wantSealed(t, o, three)

	// The newest three; the current one can not be discarded.
	put(4, []string{"m_0"}, 1, 2, 3)
	replaced(2, two)
	put(5, []string{"m_0"}, 2, 3, 4)
	replaced(1, store.Sealed{})
	put(6, []string{"m_0"}, 3, 4, 5)
	if err := w.db.DropSealedReplaced(ctx, o, 6); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("the current key was discarded: %v", err)
	}
	if err := w.db.DropSealedReplaced(ctx, o, 4); err != nil {
		t.Fatal(err)
	}
	replaced(4, store.Sealed{})
	if _, left := dump(t, w.db.SQL(), `SELECT generation FROM sealed_docs WHERE generation IN (1, 2, 4)
		UNION ALL SELECT generation FROM sealed_wraps WHERE generation IN (1, 2, 4)`); len(left) != 0 {
		t.Fatalf("left of the sets that are gone: %v", left)
	}
	// Kept as well: a set that was replaced after its last machine was removed.
	seven := put(7, []string{"m_0"}, 3, 5, 6)
	if _, err := w.db.RevokeMachine(ctx, "m_0", w.now, audit.Event{Type: audit.MachineRevoked, ActorID: owner}); err != nil {
		t.Fatal(err)
	}
	next := namesWrite(8, keyN(8), "names", "m_2") // over 7, and 8 since the removal
	next.Workspace = doc(7, keyN(8), "layout")
	w.putSealed(t, o, next, store.Sealed{Key: keyN(8), Names: doc(9, keyN(8), "names"), Workspace: doc(8, keyN(8), "layout"),
		Wraps: wrapsFor(keyN(8), "m_2"), Replaced: []uint32{5, 6, 7}})
	seven.Wraps, seven.Names = nil, doc(8, keyN(7), "names")
	replaced(7, seven)
}

// A wrap that does not open is replaced alone: the others stay as they are, byte for byte.
func TestSealedOneWrapReplaced(t *testing.T) {
	w := newShareWorld(t)
	o, k := ownersNames(w), keyN(1)
	is := store.Sealed{Key: k, Names: doc(1, k, "names"), Wraps: wrapsFor(k, "m_0", "m_1", "m_2")}
	w.putSealed(t, o, namesWrite(0, k, "names", "m_0", "m_1", "m_2"), is)
	next := namesWrite(1, k, "names", "m_0", "m_1", "m_2")
	next.Wraps[1].Wrap = []byte("made again")
	is.Names, is.Wraps = doc(2, k, "names"), next.Wraps
	w.putSealed(t, o, next, is)
}

// Every writer at once from the same revision: one is stored, and the others are told so.
func TestSealedWritersAtOnce(t *testing.T) {
	w := newShareWorld(t)
	o := ownersNames(w)
	for base := range int64(3) {
		const writers = 8
		var wg sync.WaitGroup
		won := make([]bool, writers)
		curs := make([]store.Sealed, writers)
		for i := range writers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				k := keyN(1)
				if base == 0 { // first browsers, each with a key of its own
					k.ID[5] = byte(i)
				} else if cur, err := w.db.Sealed(context.Background(), o); err == nil {
					k = cur.Key
				}
				var err error
				curs[i], won[i], err = w.db.PutSealed(context.Background(), o, namesWrite(base, k, fmt.Sprintf("%d by %d", base, i), "m_0"), w.now)
				if err != nil {
					t.Error(err)
				}
			}()
		}
		wg.Wait()
		winner := -1
		for i, ok := range won {
			if ok && winner >= 0 {
				t.Fatalf("from revision %d both %d and %d were stored", base, winner, i)
			}
			if ok {
				winner = i
			}
		}
		if winner < 0 {
			t.Fatalf("from revision %d none was stored", base)
		}
		for i, c := range curs {
			if c.Names == nil || c.Names.Revision != base+1 || !reflect.DeepEqual(c, curs[winner]) {
				t.Fatalf("writer %d was shown %s, stored %s", i, show(c), show(curs[winner]))
			}
		}
	}
}

func TestSealedIsTheUsersAlone(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	o, k := ownersNames(w), keyN(1)
	mine := store.Sealed{Key: k, Names: doc(1, k, "the owner's"), Workspace: doc(1, k, "the owner's"), Wraps: wrapsFor(k, "m_0")}
	first := namesWrite(0, k, "the owner's", "m_0")
	first.Workspace = doc(0, k, "the owner's")
	w.putSealed(t, o, first, mine)
	others := map[string]store.SealedOwner{
		"another user":                 {TenantID: "t_bob", UserID: bob},
		"another user in the tenant":   {TenantID: w.tenant, UserID: bob},
		"the user in another's tenant": {TenantID: "t_bob", UserID: owner},
	}
	for name, other := range others {
		w.wantSealed(t, other, store.Sealed{})
		w.refuseSealed(t, other, name+" over the owner's names", namesWrite(1, k, "forged"), store.Sealed{})
		w.refuseSealed(t, other, name+" over the owner's layout", store.Sealed{Workspace: doc(1, k, "forged")}, store.Sealed{})
		// Nor may a wrap name a machine that is not in that tenant and that user's.
		if _, stored, err := w.db.PutSealed(ctx, other, namesWrite(0, k, "forged", "m_0"), w.now); stored || !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("%s wrapped a key for the owner's machine: stored=%v %v", name, stored, err)
		}
		w.wantSealed(t, other, store.Sealed{})
		// Their own write, first or later, reaches nothing of the owner's.
		w.putSealed(t, other, namesWrite(0, k, "theirs"), store.Sealed{Key: k, Names: doc(1, k, "theirs")})
		w.putSealed(t, other, namesWrite(1, k, "theirs"), store.Sealed{Key: k, Names: doc(2, k, "theirs")})
		w.wantSealed(t, o, mine)
	}
	// One bad wrap among good ones stores nothing at all.
	for _, m := range []string{"m_none", ""} {
		if _, stored, err := w.db.PutSealed(ctx, o, namesWrite(1, k, "next", "m_1", m, "m_2"), w.now); stored || !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("a wrap for %q: stored=%v %v", m, stored, err)
		}
	}
	w.wantSealed(t, o, mine)
}

func TestSealedWrapsGoWithTheMachine(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	o, k := ownersNames(w), keyN(1)
	before := namesWrite(0, k, "names", "m_0", "m_1")
	before.Workspace = doc(0, k, "layout")
	w.putSealed(t, o, before, store.Sealed{Key: k, Names: doc(1, k, "names"), Workspace: doc(1, k, "layout"), Wraps: wrapsFor(k, "m_0", "m_1")})
	if _, err := w.db.RevokeMachine(ctx, "m_0", w.now, audit.Event{Type: audit.MachineRevoked, ActorID: owner}); err != nil {
		t.Fatal(err)
	}
	after := store.Sealed{Key: k, Names: doc(2, k, "names"), Workspace: doc(1, k, "layout"), Wraps: wrapsFor(k, "m_1")}
	w.wantSealed(t, o, after)
	if _, left := dump(t, w.db.SQL(), `SELECT * FROM sealed_wraps WHERE machine_id = 'm_0'`); len(left) != 0 {
		t.Fatalf("the removed machine's wrap is still stored: %v", left)
	}
	// A browser that read the set before the removal cannot put the wrap back, at either revision.
	w.refuseSealed(t, o, "a write from before the removal", namesWrite(1, k, "names", "m_0", "m_1"), after)
	if _, stored, err := w.db.PutSealed(ctx, o, namesWrite(2, k, "names", "m_0", "m_1"), w.now); stored || !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a wrap for a removed machine: stored=%v %v", stored, err)
	}
	w.wantSealed(t, o, after)
}

// Whatever deletes the account's rows takes the sealed ones with them: it need not know of them, and
// is not refused for them.
func TestSealedGoesWithTheAccount(t *testing.T) {
	w := newShareWorld(t)
	k := keyN(1)
	theirs := namesWrite(0, k, "bob's")
	theirs.Workspace = doc(0, k, "bob's")
	w.putSealed(t, store.SealedOwner{TenantID: "t_bob", UserID: bob}, theirs, store.Sealed{Key: k, Names: doc(1, k, "bob's"), Workspace: doc(1, k, "bob's")})
	mine := store.Sealed{Key: k, Names: doc(1, k, "the owner's"), Wraps: wrapsFor(k, "m_0", "m_1")}
	w.putSealed(t, ownersNames(w), namesWrite(0, k, "the owner's", "m_0", "m_1"), mine)
	for _, q := range []string{
		`DELETE FROM machine_keys WHERE machine_id = 'm_1'`, `DELETE FROM machines WHERE id = 'm_1'`,
		`DELETE FROM user_identities WHERE user_id = 'u_bob'`, `DELETE FROM memberships WHERE user_id = 'u_bob'`,
		`DELETE FROM tenants WHERE personal_of = 'u_bob'`, `DELETE FROM users WHERE id = 'u_bob'`,
	} {
		if _, err := w.db.SQL().Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	for _, table := range []string{"sealed_keys", "sealed_docs"} {
		if _, left := dump(t, w.db.SQL(), `SELECT user_id FROM `+table); len(left) != 1 || left[0][0] != owner {
			t.Fatalf("%s left: %v", table, left)
		}
	}
	mine.Wraps = wrapsFor(k, "m_0")
	w.wantSealed(t, ownersNames(w), mine)
}

// The tables hold the bounds too, whatever wrote to them.
func TestSealedTablesRefuse(t *testing.T) {
	w := newShareWorld(t)
	k := keyN(1)
	next := namesWrite(0, k, "x", "m_0")
	next.Workspace = doc(0, k, "x")
	w.putSealed(t, ownersNames(w), next, store.Sealed{Key: k, Names: doc(1, k, "x"), Workspace: doc(1, k, "x"), Wraps: wrapsFor(k, "m_0")})
	for name, q := range map[string]string{
		"a third document":         `UPDATE sealed_docs SET doc = 'other' WHERE doc = 'names'`,
		"a document not padded":    `UPDATE sealed_docs SET sealed = zeroblob(5000)`,
		"names over 128 KiB":       `UPDATE sealed_docs SET sealed = zeroblob(262144) WHERE doc = 'names'`,
		"a layout over 32 KiB":     `UPDATE sealed_docs SET sealed = zeroblob(65536) WHERE doc = 'workspace'`,
		"text for a document":      `UPDATE sealed_docs SET sealed = printf('%4096s', 'readable')`,
		"revision 0":               `UPDATE sealed_docs SET revision = 0`,
		"an empty wrap":            `UPDATE sealed_wraps SET wrap = x''`,
		"a wrap over 256 bytes":    `UPDATE sealed_wraps SET wrap = zeroblob(257)`,
		"a key id of another size": `UPDATE sealed_keys SET key_id = zeroblob(15)`,
		"generation 0":             `INSERT INTO sealed_keys (tenant_id, user_id, generation, key_id) VALUES ('t_1', 'u_bob', 0, zeroblob(16))`,
		"two current keys":         `INSERT INTO sealed_keys (tenant_id, user_id, generation, key_id) VALUES ('t_1', 'u_1', 2, zeroblob(16))`,
	} {
		if _, err := w.db.SQL().Exec(q); err == nil {
			t.Errorf("the table took %s", name)
		}
	}
	for _, q := range []string{`UPDATE sealed_docs SET sealed = zeroblob(131072) WHERE doc = 'names'`,
		`UPDATE sealed_docs SET sealed = zeroblob(32768) WHERE doc = 'workspace'`} {
		if _, err := w.db.SQL().Exec(q); err != nil {
			t.Errorf("%s: %v", q, err)
		}
	}
}
