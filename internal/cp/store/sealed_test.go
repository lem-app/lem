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

func ownersNames(w *shareWorld) store.SealedKey {
	return store.SealedKey{TenantID: w.tenant, UserID: owner, Doc: "names"}
}

func sealedDoc(s string, machines ...string) store.SealedDoc {
	d := store.SealedDoc{Sealed: []byte(s)}
	for _, m := range machines {
		d.Wraps = append(d.Wraps, store.SealedWrap{MachineID: m, Wrap: []byte("wrap of " + s + " for " + m)})
	}
	return d
}

func (w *shareWorld) putSealed(t *testing.T, k store.SealedKey, base int64, d store.SealedDoc) store.SealedDoc {
	t.Helper()
	cur, stored, err := w.db.PutSealedDoc(context.Background(), k, base, d, w.now)
	if err != nil || !stored || cur.Revision != base+1 {
		t.Fatalf("write over %d: %+v stored=%v %v", base, cur, stored, err)
	}
	return cur
}

func (w *shareWorld) wantSealed(t *testing.T, k store.SealedKey, rev int64, d store.SealedDoc) {
	t.Helper()
	d.Revision = rev
	got, err := w.db.SealedDoc(context.Background(), k)
	if err != nil || !reflect.DeepEqual(got, d) {
		t.Fatalf("%s: %+v %v, want %+v", k.Doc, got, err, d)
	}
}

func TestSealedDocCompareAndSet(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	k := ownersNames(w)
	w.wantSealed(t, k, 0, store.SealedDoc{})
	w.putSealed(t, k, 0, sealedDoc("one", "m_0", "m_1"))
	two := sealedDoc("two", "m_1")
	w.putSealed(t, k, 1, two)
	w.wantSealed(t, k, 2, two)
	for _, base := range []int64{0, 1, 3, 1<<53 - 1} {
		cur, stored, err := w.db.PutSealedDoc(ctx, k, base, sealedDoc("stale", "m_0"), w.now)
		if err != nil || stored || cur.Revision != 2 || string(cur.Sealed) != "two" || !reflect.DeepEqual(cur.Wraps, two.Wraps) {
			t.Fatalf("a write naming %d over 2: %+v stored=%v %v", base, cur, stored, err)
		}
	}
	w.wantSealed(t, k, 2, two)
	// The two documents are apart: neither a write nor its revision reaches the other.
	layout := k
	layout.Doc = "workspace"
	w.wantSealed(t, layout, 0, store.SealedDoc{})
	if cur, stored, err := w.db.PutSealedDoc(ctx, layout, 2, sealedDoc("layout"), w.now); err != nil || stored || cur.Revision != 0 {
		t.Fatalf("a revision of the other document: %+v stored=%v %v", cur, stored, err)
	}
	w.putSealed(t, layout, 0, sealedDoc("layout"))
	w.wantSealed(t, k, 2, two)
}

// Every writer at once from the same revision: one is stored, and the others are told so.
func TestSealedDocWritersAtOnce(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	k := ownersNames(w)
	for base := range int64(3) {
		const writers = 8
		var wg sync.WaitGroup
		won := make([]bool, writers)
		curs := make([]store.SealedDoc, writers)
		for i := range writers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				var err error
				curs[i], won[i], err = w.db.PutSealedDoc(ctx, k, base, sealedDoc(fmt.Sprintf("%d by %d", base, i), "m_0"), w.now)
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
			if c.Revision != base+1 || !reflect.DeepEqual(c, curs[winner]) {
				t.Fatalf("writer %d was shown %+v, stored %+v", i, c, curs[winner])
			}
		}
	}
}

func TestSealedDocIsTheUsersAlone(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	k := ownersNames(w)
	mine := sealedDoc("the owner's", "m_0")
	w.putSealed(t, k, 0, mine)
	for name, other := range map[string]store.SealedKey{
		"another user":                     {TenantID: "t_bob", UserID: bob, Doc: "names"},
		"another user in the tenant":       {TenantID: w.tenant, UserID: bob, Doc: "names"},
		"the user in another's tenant":     {TenantID: "t_bob", UserID: owner, Doc: "names"},
		"the user's own, another tenant's": {TenantID: "t_carol", UserID: owner, Doc: "names"},
	} {
		w.wantSealed(t, other, 0, store.SealedDoc{})
		if cur, stored, err := w.db.PutSealedDoc(ctx, other, 1, sealedDoc("forged"), w.now); err != nil || stored ||
			cur.Revision != 0 || cur.Sealed != nil {
			t.Fatalf("%s wrote over it or was shown it: %+v stored=%v %v", name, cur, stored, err)
		}
		// Nor may a wrap name a machine that is not in that tenant and that user's.
		if _, stored, err := w.db.PutSealedDoc(ctx, other, 0, sealedDoc("forged", "m_0"), w.now); stored || !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("%s wrapped a key for the owner's machine: stored=%v %v", name, stored, err)
		}
		w.wantSealed(t, other, 0, store.SealedDoc{})
	}
	w.wantSealed(t, k, 1, mine)
	// One bad wrap among good ones stores nothing at all.
	for _, m := range []string{"m_none", ""} {
		if _, stored, err := w.db.PutSealedDoc(ctx, k, 1, sealedDoc("next", "m_1", m, "m_2"), w.now); stored || !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("a wrap for %q: stored=%v %v", m, stored, err)
		}
	}
	w.wantSealed(t, k, 1, mine)
}

func TestSealedWrapsGoWithTheMachine(t *testing.T) {
	ctx := context.Background()
	w := newShareWorld(t)
	k := ownersNames(w)
	layout := k
	layout.Doc = "workspace"
	before := sealedDoc("names", "m_0", "m_1")
	w.putSealed(t, k, 0, before)
	w.putSealed(t, layout, 0, sealedDoc("layout", "m_1"))
	if _, err := w.db.RevokeMachine(ctx, "m_0", w.now, audit.Event{Type: audit.MachineRevoked, ActorID: owner}); err != nil {
		t.Fatal(err)
	}
	after := sealedDoc("names", "m_1")
	w.wantSealed(t, k, 2, after)
	w.wantSealed(t, layout, 1, sealedDoc("layout", "m_1"))
	if _, left := dump(t, w.db.SQL(), `SELECT * FROM sealed_wraps WHERE machine_id = 'm_0'`); len(left) != 0 {
		t.Fatalf("the removed machine's wraps are still stored: %v", left)
	}
	// A browser that read them before the removal cannot put the wrap back, at either revision.
	if _, stored, err := w.db.PutSealedDoc(ctx, k, 1, before, w.now); err != nil || stored {
		t.Fatalf("a write from before the removal: stored=%v %v", stored, err)
	}
	if _, stored, err := w.db.PutSealedDoc(ctx, k, 2, before, w.now); stored || !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a wrap for a removed machine: stored=%v %v", stored, err)
	}
	w.wantSealed(t, k, 2, after)
}

// Whatever deletes the account's rows takes the sealed ones with them: it need not know of them, and
// is not refused for them.
func TestSealedDocsGoWithTheAccount(t *testing.T) {
	w := newShareWorld(t)
	k := store.SealedKey{TenantID: "t_bob", UserID: bob, Doc: "names"}
	w.putSealed(t, k, 0, sealedDoc("bob's"))
	mine := sealedDoc("the owner's", "m_0", "m_1")
	w.putSealed(t, ownersNames(w), 0, mine)
	for _, q := range []string{
		`DELETE FROM machine_keys WHERE machine_id = 'm_1'`, `DELETE FROM machines WHERE id = 'm_1'`,
		`DELETE FROM user_identities WHERE user_id = 'u_bob'`, `DELETE FROM memberships WHERE user_id = 'u_bob'`,
		`DELETE FROM tenants WHERE personal_of = 'u_bob'`, `DELETE FROM users WHERE id = 'u_bob'`,
	} {
		if _, err := w.db.SQL().Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	if _, left := dump(t, w.db.SQL(), `SELECT user_id, revision FROM sealed_docs`); len(left) != 1 || left[0][0] != owner {
		t.Fatalf("sealed documents left: %v", left)
	}
	w.wantSealed(t, ownersNames(w), 1, sealedDoc("the owner's", "m_0"))
}

// The table holds the bounds too, whatever wrote to it.
func TestSealedTablesRefuse(t *testing.T) {
	w := newShareWorld(t)
	w.putSealed(t, ownersNames(w), 0, sealedDoc("x", "m_0"))
	for name, q := range map[string]string{
		"a third document":        `UPDATE sealed_docs SET doc = 'other'`,
		"an empty document":       `UPDATE sealed_docs SET sealed = x''`,
		"a document over 128 KiB": `UPDATE sealed_docs SET sealed = zeroblob(131073)`,
		"text for a document":     `UPDATE sealed_docs SET sealed = 'readable'`,
		"an empty wrap":           `UPDATE sealed_wraps SET wrap = x''`,
		"a wrap over 256 bytes":   `UPDATE sealed_wraps SET wrap = zeroblob(257)`,
		"revision 0":              `UPDATE sealed_docs SET revision = 0`,
	} {
		if _, err := w.db.SQL().Exec(q); err == nil {
			t.Errorf("the table took %s", name)
		}
	}
	for _, q := range []string{`UPDATE sealed_docs SET sealed = zeroblob(131072)`, `UPDATE sealed_wraps SET wrap = zeroblob(256)`} {
		if _, err := w.db.SQL().Exec(q); err != nil {
			t.Errorf("%s: %v", q, err)
		}
	}
}
