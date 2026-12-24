// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"slices"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

func (r *rig) news(what string, want ...Event) {
	r.t.Helper()
	if got := r.g.News(); !slices.Equal(got, want) {
		r.t.Errorf("%s: news %+v\nwant %+v", what, got, want)
	}
	if err := r.g.Settle(); err != nil {
		r.t.Error(err)
	}
}

func named(p *locktest.Passkey) string { return p.Entry().Name() }

func headOf(l *locktest.Lock) string {
	h := l.Head()
	return protocol.EncodeBase64URL(h[:])
}

func TestEachChangeIsNewsOnce(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.news("turned on", Event{What: TurnedOn, By: named(r.passkey), Head: headOf(r.lock)})
	r.news("asked again")

	third := locktest.NewPasskey()
	add := r.lock.Change(r.passkey, locktest.Add(third))
	at2 := *r.lock
	r.take(r.lock, "", add)
	added := Event{What: PasskeyAdded, Passkey: named(third), By: named(r.passkey), Head: headOf(r.lock), Dated: time.Unix(int64(third.Entry().AddedAt), 0)}
	r.news("added", added)
	r.take(r.lock, "", add)
	r.news("the same Change again")

	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.NewEpoch))
	r.news("other browsers signed out")

	remove := r.lock.NextWithPass(r.other, r.browser, r.now, time.Hour, locktest.Remove(2))
	r.lock.Adopt(remove)
	removed := Event{What: PasskeyRemoved, Passkey: named(third), By: named(r.other), Head: headOf(r.lock), Dated: r.now}
	r.take(r.lock, "", add, r.lock.Changes[1], remove)
	r.news("removed, after two it had", removed)

	r.take(&at2, refusedFork, at2.Change(r.passkey, locktest.Add(locktest.NewPasskey())))
	r.news("a branch, refused")
	bad := *r.lock
	bad.Changes = slices.Clone(bad.Changes)
	forged := bad.Next(locktest.NewPasskey(), locktest.Add(locktest.NewPasskey()))
	r.take(&bad, refusedBad, forged)
	r.news("signed by a stranger, refused")

	r.open()
	r.news("a restart")
	off := r.lock.Change(r.passkey, locktest.TurnOff)
	r.take(r.lock, "", off)
	r.news("turned off", Event{What: TurnedOff, By: named(r.passkey), Head: headOf(r.lock)})

	st, err := Inspect(r.dir, account)
	if err != nil || len(st.Latest) != 3 || st.Latest[0] != added || st.Latest[1] != removed || st.Latest[2].What != TurnedOff {
		t.Errorf("at the machine: %+v %v", st.Latest, err)
	}
}

// One Change can put a passkey in and take another out, and the news is both. A key put under the ID
// of the one before is another passkey.
func TestAnotherKeyUnderTheSameIDIsNews(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.g.News()
	theirs := r.other.Impostor()
	r.take(r.lock, "", r.lock.Change(r.passkey, func(p *lock.Trust) {
		locktest.NewEpoch(p)
		p.Passkeys[1] = theirs.Entry()
	}))
	got := r.g.News()
	if len(got) != 2 || got[0].What != PasskeyAdded || got[0].Passkey != named(theirs) || got[1].What != PasskeyRemoved || got[1].Passkey != named(r.other) {
		t.Errorf("news %+v", got)
	}
}

func TestLatestIsTheLastFive(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	var want string
	for range 3 {
		p := locktest.NewPasskey()
		r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Add(p)))
		r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Remove(2)))
		want = named(p)
	}
	st, err := Inspect(r.dir, account)
	if err != nil || len(st.Latest) != 5 || st.Latest[0].What != PasskeyRemoved || st.Latest[4].What != PasskeyRemoved || st.Latest[4].Passkey != want {
		t.Errorf("%+v %v", st.Latest, err)
	}
}

// What was in the lock a machine was added with is not news there. What was signed after it is, even
// when it comes in the part that completes the chain.
func TestAJoiningMachineTellsOnlyWhatCameAfter(t *testing.T) {
	for _, parts := range []int{1, 2} {
		r := newRig(t)
		l := r.newLock()
		l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
		r.join(l)
		late := locktest.NewPasskey()
		l.Change(r.passkey, locktest.Add(late))
		if parts == 1 {
			if got := r.g.Take(l.JoinTake(l.Head(), l.Changes...)); got != "" {
				t.Fatal(got)
			}
		} else {
			first := l.JoinTake(l.State.Trust().Prev, l.Changes[0])
			if got := r.g.Take(first); got != "" {
				t.Fatal(got)
			}
			r.news("the chain it was added with")
			r.take(l, "", l.Changes[1])
		}
		if got := r.g.News(); len(got) != 1 || got[0].What != PasskeyAdded || got[0].Passkey != named(late) {
			t.Errorf("in %d parts: %+v", parts, got)
		}
	}
}

// Whoever starts a lock from a chain has it end with their passkey: the news is that Lock is on.
func TestALockStartedFromAChainIsTurnedOn(t *testing.T) {
	r := newRig(t)
	l := r.newLock()
	l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	l.Grant(r.passkey, r.browser, r.now, time.Hour)
	if got := r.g.Take(l.JoinTake(l.Head(), l.Changes...)); got != "" {
		t.Fatal(got)
	}
	r.news("a chain on offer")
	if err := r.start(l); err != nil {
		t.Fatal(err)
	}
	r.news("started", Event{What: TurnedOn, By: named(r.passkey), Head: headOf(l)})
}

// A Change that is on disk is in force once the machine reads it, whatever went wrong after.
func TestAChangeHalfWrittenIsNews(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.g.News()
	p := locktest.NewPasskey()
	add := r.lock.Change(r.passkey, locktest.Add(p))
	r.g.afterWrite = func() { unread = func() error { return syscall.EMFILE } }
	r.take(r.lock, string(Unwritable), add)
	unread, r.g.afterWrite = nil, nil
	if r.g.Off() {
		t.Fatal("off")
	}
	if got := r.g.News(); len(got) != 1 || got[0].Passkey != named(p) {
		t.Errorf("news %+v", got)
	}
}

func TestAFileReadAgainIsNoNews(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.g.News()
	good, err := r.dir.ReadFile(File, maxFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, b := range [][]byte{[]byte("{"), good} {
		if err := r.dir.WriteFile(File, b); err != nil {
			t.Fatal(err)
		}
		r.g.Off()
	}
	if r.g.Problem() != nil {
		t.Fatal(r.g.Problem())
	}
	r.news("damaged and put back")
}

// The Change is in force and the engine stops, before the news was asked for or before it reached the
// owner: the next start has it, until it is settled.
func TestNewsOutlastsTheEngine(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	on := Event{What: TurnedOn, By: named(r.passkey), Head: headOf(r.lock)}
	r.open()
	if got := r.g.News(); len(got) != 1 || got[0] != on {
		t.Fatalf("Lock turned on and a restart: %+v", got)
	}
	p := locktest.NewPasskey()
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Add(p)))
	for _, after := range []string{"before it was asked for", "before it reached anybody"} {
		r.open()
		got := r.g.News()
		if len(got) != 2 || got[0] != on || got[1].What != PasskeyAdded || got[1].Passkey != named(p) {
			t.Fatalf("stopped %s: %+v", after, got)
		}
	}
	if err := r.g.Settle(); err != nil {
		t.Fatal(err)
	}
	r.open()
	r.news("settled, and a restart")

	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Remove(2)))
	if err := r.g.Settle(); err != nil {
		t.Fatal(err)
	}
	r.open()
	if got := r.g.News(); len(got) != 1 || got[0].What != PasskeyRemoved {
		t.Errorf("settled before it was given: %+v", got)
	}

	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey())))
	if err := r.g.Settle(); err != nil {
		t.Fatal(err)
	}
	r.open()
	if got := r.g.News(); len(got) != 1 || got[0].What != PasskeyAdded {
		t.Errorf("a Change came between the news and its settling: %+v", got)
	}
}

// An engine from before this kept no such file: what its lock holds already is no news.
func TestNewsBeginsAtTheLockAsItIs(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey())))
	if err := r.dir.Remove(toldFile); err != nil {
		t.Fatal(err)
	}
	r.open()
	r.news("the first start")
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Remove(2)))
	r.open()
	if got := r.g.News(); len(got) != 1 || got[0].What != PasskeyRemoved {
		t.Errorf("and the next: %+v", got)
	}
}

func TestAJoiningMachineTellsWhatCameAfterARestart(t *testing.T) {
	r := newRig(t)
	l := r.newLock()
	l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.join(l)
	late := locktest.NewPasskey()
	l.Change(r.passkey, locktest.Add(late))
	if got := r.g.Take(l.JoinTake(l.State.Trust().Prev, l.Changes[0])); got != "" {
		t.Fatal(got)
	}
	r.open()
	r.take(l, "", l.Changes[1])
	r.open()
	if got := r.g.News(); len(got) != 1 || got[0].Passkey != named(late) {
		t.Errorf("news %+v", got)
	}
}

func TestADamagedFilePutBackWithALaterChangeIsNews(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.news("on", Event{What: TurnedOn, By: named(r.passkey), Head: headOf(r.lock)})
	other, err := Open(Config{Dir: r.dir, Machine: here, Account: account, Key: machineKey, Now: r.g.cfg.Now})
	if err != nil {
		t.Fatal(err)
	}
	c := r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	if got := other.Take(locktest.Take(r.lock.Head(), c)); got != "" {
		t.Fatal(got)
	}
	later, err := r.dir.ReadFile(File, maxFile)
	if err != nil {
		t.Fatal(err)
	}
	for _, b := range [][]byte{[]byte("{"), later} {
		if err := r.dir.WriteFile(File, b); err != nil {
			t.Fatal(err)
		}
		r.g.Off()
	}
	if got := r.g.News(); len(got) != 1 || got[0].What != PasskeyAdded {
		t.Errorf("news %+v", got)
	}
}

// An engine that stops each time before the news is settled would tell it at every start. A Change
// that came later has three tellings of its own.
func TestNewsIsGivenAtThreeStartsAtMost(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.g.News()
	if err := r.g.Settle(); err != nil {
		t.Fatal(err)
	}
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey())))
	var got []string
	give := func() {
		what := ""
		for _, e := range r.g.News() {
			what += e.What + " "
		}
		got = append(got, what)
	}
	give()
	r.open()
	give()
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Remove(2)))
	give()
	for range 5 {
		r.open()
		give()
	}
	both, late := PasskeyAdded+" "+PasskeyRemoved+" ", PasskeyRemoved+" "
	if want := []string{PasskeyAdded + " ", PasskeyAdded + " ", late, both, late, "", "", ""}; !slices.Equal(got, want) {
		t.Errorf("given %q\nwant  %q", got, want)
	}
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey())))
	if got := r.g.News(); len(got) != 1 || got[0].What != PasskeyAdded {
		t.Errorf("the next Change: %+v", got)
	}
}
