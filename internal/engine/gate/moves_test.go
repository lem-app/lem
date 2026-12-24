// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// How a machine moves: what it is given, one after another, and what it then says of itself. The gate is
// held to protocol/vectors/lock-moves-v1.json here, and the machine that the dashboard's tests put in its
// place in web/dashboard/src/lock/moves.test.ts. Well-formed input only: for any other the two may give
// another reason.
type moves struct {
	Now       int64       `json:"now"`
	AccountID string      `json:"account_id"`
	Machine   moveMachine `json:"machine"`
	Cases     []moveCase  `json:"cases"`
}

type moveMachine struct {
	CPOrigin   string `json:"cp_origin"`
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`
}

type moveCase struct {
	ID    string `json:"id"`
	Moves []move `json:"moves"`
}

// One of take, start, off_by_hand and join, and how the machine stands after it.
type move struct {
	Take      *wire.LockTake `json:"take,omitempty"`
	Start     *moveStart     `json:"start,omitempty"`
	OffByHand bool           `json:"off_by_hand,omitempty"`
	Join      *moveJoin      `json:"join,omitempty"`
	Then      moved          `json:"then"`
}

type moveStart struct {
	Args wire.LockStartArgs `json:"args"`
	// What the browser shows with it, before it is sealed: its proof is over the operation below.
	Shown string `json:"shown"`
	Key   string `json:"key"`
}

type moveJoin struct {
	LockID string `json:"lock_id"`
	Head   string `json:"head"`
}

type moved struct {
	// Why Changes were not taken; for a start, any reason is "no".
	Refused string `json:"refused,omitempty"`
	State   string `json:"state"`
	LockID  string `json:"lock_id,omitempty"`
	Head    string `json:"head,omitempty"`
	Seq     uint64 `json:"seq,omitempty"`
	// It made its lock key anew.
	NewKey bool `json:"new_key,omitempty"`
	// It has the key to the names of the passkeys.
	Named bool `json:"named,omitempty"`
}

func (r *rig) move(m move) (then moved) {
	r.t.Helper()
	key := r.namesReport().Key
	switch {
	case m.Take != nil:
		then.Refused = r.g.Take(*m.Take)
	case m.Start != nil:
		shown, err := protocol.DecodeBase64URL(m.Start.Shown)
		if err != nil {
			r.t.Fatal(err)
		}
		if r.g.Start(m.Start.Args, r.opened(m.Start.Key), r.seal(shown)) != nil {
			then.Refused = "no"
		}
	case m.OffByHand:
		if err := Forget(r.dir); err != nil {
			r.t.Fatal(err)
		}
	case m.Join != nil:
		id, err := hash32(m.Join.LockID)
		if err != nil {
			r.t.Fatal(err)
		}
		head, err := hash32(m.Join.Head)
		if err != nil {
			r.t.Fatal(err)
		}
		if err := Join(r.dir, id, head); err != nil {
			r.t.Fatal(err)
		}
	}
	rep := r.namesReport()
	then.State, then.LockID, then.Head, then.Seq = rep.State, rep.LockID, rep.Head, uint64(rep.Seq)
	then.NewKey, then.Named = rep.Key != key, rep.NamesKey != ""
	return then
}

// Every case, made anew with other keys, and with no word yet of what the machine says.
func moveCases(r *rig) []moveCase {
	take := func(t wire.LockTake) move { return move{Take: &t} }
	named := func(t wire.LockTake, key [32]byte) move {
		t.NamesKey = protocol.EncodeBase64URL(key[:])
		return take(t)
	}
	n := 0
	start := func(l *locktest.Lock) move {
		n++
		key := fmt.Sprintf("op_%d", n)
		o := r.opened(key)
		shown := l.Operation(r.browser, lock.OperationProof{Machine: here, Head: l.Head(), RequestHash: o.RequestHash, Key: o.Key, NotAfter: o.NotAfter})
		return move{Start: &moveStart{Args: l.StartArgs(), Shown: protocol.EncodeBase64URL(shown), Key: key}}
	}
	join := func(l *locktest.Lock) move {
		id, head := l.ID, l.Head()
		return move{Join: &moveJoin{LockID: protocol.EncodeBase64URL(id[:]), Head: protocol.EncodeBase64URL(head[:])}}
	}
	byHand := move{OffByHand: true}
	grant := func(l *locktest.Lock) { l.Grant(r.passkey, r.browser, r.now, time.Hour) }
	add := func() func(*lock.Trust) { return locktest.Add(locktest.NewPasskey()) }
	var cases []moveCase
	is := func(id string, m ...move) { cases = append(cases, moveCase{ID: id, Moves: m}) }

	l := r.newLock()
	on := start(l)
	at1 := *l
	one, two := l.Change(r.passkey, add()), l.Change(r.passkey, locktest.Remove(1))
	mid := at1
	mid.Adopt(one)
	is("changes, in order, again, and all at once", on, take(locktest.Take(mid.Head(), one)), take(locktest.Take(mid.Head(), one)), take(locktest.Take(l.Head(), one, two)))
	is("a Change with one missing before it", on, take(locktest.Take(l.Head(), two)), take(locktest.Take(l.Head(), one, two)))
	side := at1
	other := side.Change(r.passkey, locktest.NewEpoch)
	is("a Change on a state it has gone on from", on, take(locktest.Take(mid.Head(), one)), take(locktest.Take(side.Head(), other)))
	is("a Change for a machine with no lock", take(locktest.Take(mid.Head(), one)))
	is("a lock started twice", on, on)

	l = r.newLock()
	on = start(l)
	whole := l.JoinTake(l.Head())
	next := r.newLock()
	is("a second lock beside the first", on, start(next), take(next.JoinTake(next.Head())))
	l.Grant(r.passkey, r.browser, r.now, time.Hour)
	on = start(l)
	nextOn := func(l *locktest.Lock) move { grant(l); return start(l) }
	off := *l
	ends := off.Change(r.passkey, locktest.TurnOff)
	again := start(l)
	is("a lock turned off by a Change does not start again, and another does", take(whole), on, take(locktest.Take(off.Head(), ends)), again,
		take(whole), take(next.JoinTake(next.Head())), nextOn(next))
	is("a lock taken off by hand does not start again, and another does", take(whole), on, byHand, again, take(whole), take(next.JoinTake(next.Head())), nextOn(next))

	l = r.newLock()
	first, second := l.Change(r.passkey, add()), l.Change(r.passkey, add())
	part := *l
	part.Changes = nil
	grant(l)
	late := start(l)
	mid = *l
	is("a chain started at its head", take(l.JoinTake(l.Head(), first, second)), late)
	is("a start with no chain handed over", late)
	short := locktest.New(account, r.passkey, r.browser, r.now, time.Hour, r.other)
	shortHead := short.Head()
	c1 := short.Change(r.passkey, add())
	c1Head := short.Head()
	c2 := short.Change(r.passkey, add())
	grant(short)
	lateShort := start(short)
	is("a chain cut short is not started, and is once the rest has come", take(short.JoinTake(c1Head, c1)), lateShort, take(locktest.Take(short.Head(), c2)), lateShort)
	is("a chain in parts, the first without a Change", take(short.JoinTake(shortHead)), take(locktest.Take(c1Head, c1)), take(locktest.Take(short.Head(), c2)), lateShort)
	is("a part with one missing before it", take(short.JoinTake(shortHead)), take(locktest.Take(short.Head(), c2)), lateShort)
	is("another chain in the place of the one on offer", take(short.JoinTake(short.Head(), c1, c2)), take(mid.JoinTake(mid.Head(), first, second)), late)

	joined := join(short)
	is("a machine added with a lock takes its chain in parts", joined, take(short.JoinTake(c1Head, c1)), take(locktest.Take(short.Head(), c2)))
	is("a machine added with a lock takes its chain at once", joined, take(short.JoinTake(short.Head(), c1, c2)))
	is("a machine added with a lock keeps nothing of the end alone", joined, take(locktest.Take(short.Head(), c2)), take(short.JoinTake(short.Head(), c1, c2)))
	is("a machine added with a lock starts none", joined, lateShort, nextOn(next))
	over := *short
	last := over.Change(r.passkey, locktest.TurnOff)
	is("a machine added with a lock that was turned off since", joined, take(over.JoinTake(over.Head(), c1, c2, last)), lateShort, take(short.JoinTake(short.Head(), c1, c2)))
	is("a machine added with a lock, and taken off by hand", joined, byHand, take(short.JoinTake(short.Head(), c1, c2)))

	l = r.newLock()
	on = start(l)
	name := l.Change(r.passkey, locktest.Name(namesKey, 0, "Mac"))
	head := l.Head()
	is("names, with their key", on, named(locktest.Take(head, name), namesKey), take(locktest.Take(head)))
	is("names, and their key after them", on, take(locktest.Take(head, name)), named(locktest.Take(head), [32]byte{2}), named(locktest.Take(head), namesKey),
		named(locktest.Take(head), [32]byte{2}))
	out := l.Change(r.passkey, locktest.NewEpoch)
	is("the names stay when every pass ends", on, named(locktest.Take(head, name), namesKey), take(locktest.Take(l.Head(), out)))
	anew := l.Change(r.passkey, locktest.Name([32]byte{8}, 0, "Mac"))
	is("names begun again under another key", on, named(locktest.Take(head, name), namesKey), take(locktest.Take(l.Head(), out, anew)))
	stops := l.Change(r.passkey, locktest.TurnOff)
	is("no key to the names once the lock is off", on, named(locktest.Take(head, name), namesKey), named(locktest.Take(l.Head(), out, anew, stops), [32]byte{8}))
	is("a key to the names beside a Change that is refused", on, take(locktest.Take(head, name)), named(locktest.Take(l.Head(), anew), namesKey))
	return cases
}

var printMoves = flag.Bool("print-moves", false, "print protocol/vectors/lock-moves-v1.json, made anew: do so for a new case, never to make a red test green")

func TestMoves(t *testing.T) {
	made := moves{Now: 1795000000, AccountID: account, Machine: moveMachine{here.CPOrigin, here.MachineID, here.KeyVersion}, Cases: moveCases(newRig(t))}
	if *printMoves {
		for _, c := range made.Cases {
			r := newRig(t)
			for i := range c.Moves {
				c.Moves[i].Then = r.move(c.Moves[i])
			}
		}
		b, err := json.MarshalIndent(made, "", " ")
		if err != nil {
			t.Fatal(err)
		}
		fmt.Printf("%s\n", b)
		return
	}
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "protocol", "vectors", "lock-moves-v1.json"))
	var kept moves
	if err != nil || json.Unmarshal(b, &kept) != nil {
		t.Fatalf("the vectors: %v", err)
	}
	if len(kept.Cases) != len(made.Cases) {
		t.Fatalf("the vectors have %d cases, and moveCases makes %d: make them anew with -args -print-moves", len(kept.Cases), len(made.Cases))
	}
	for i, c := range kept.Cases {
		if c.ID != made.Cases[i].ID {
			t.Errorf("the vectors have %q where moveCases makes %q", c.ID, made.Cases[i].ID)
		}
		// The gate on what is written, and on what is signed anew: the second has other keys.
		written, anew := newRig(t), newRig(t)
		for j, m := range c.Moves {
			if got := written.move(m); got != m.Then {
				t.Errorf("%s, move %d: %+v, want %+v", c.ID, j+1, got, m.Then)
			}
			got := anew.move(made.Cases[i].Moves[j])
			if want := m.Then; got.Refused != want.Refused || got.State != want.State || got.Seq != want.Seq || got.NewKey != want.NewKey || got.Named != want.Named {
				t.Errorf("%s, move %d, signed anew: %+v, want %+v", c.ID, j+1, got, want)
			}
		}
	}
}
