// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// loop asks n times under each share and counts the answers by their code.
func (w *sworld) loop(b *cptest.Browser, n int, shares ...wire.ShareView) map[string]int {
	w.t.Helper()
	got := map[string]int{}
	for range n {
		for _, s := range shares {
			r := b.GuestConnection(s.ID, w.m.ID, s.Resource, "auto")
			if r.Status == http.StatusCreated {
				got["created"]++
			} else {
				got[r.Error()]++
			}
		}
	}
	return got
}

func (w *sworld) mayConnect(who string, r *cptest.Response) {
	w.t.Helper()
	if r.Status != http.StatusCreated {
		w.t.Errorf("%s: %d %s", who, r.Status, r.Body)
	}
}

// Two people who may only look at one terminal ask for it as fast as each is allowed to.
func TestLoopingGuestsAreTheOnesRefused(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	carol, _ := w.login("idp", cptest.Carol.Subject)
	dave, _ := w.login("other", cptest.Alice.Subject)
	bobs, carols := w.give(w.bob, trm, "terminal.viewer"), w.give(carol, trm, "terminal.viewer")
	daves := w.give(dave, trm, "terminal.viewer")
	w.snap(item(bobs), item(carols), item(daves))
	for who, got := range map[string]map[string]int{"Bob": w.loop(w.bob, 30, bobs), "Carol": w.loop(carol, 30, carols)} {
		if got["rate_limited"] != 18 {
			t.Errorf("%s's 30 requests: %v, want 18 rate limited", who, got)
		}
	}
	w.mayConnect("the owner", w.alice.Connections(w.m.ID, trm, "auto"))
	w.mayConnect("a third guest", dave.GuestConnection(daves.ID, w.m.ID, trm, "auto"))
}

// With three terminals each, no request is past a limit of the guest's own.
func TestGuestsSpendTheMachinesGuestAllowanceNeverTheOwners(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	carol, _ := w.login("idp", cptest.Carol.Subject)
	dave, _ := w.login("other", cptest.Alice.Subject)
	var bobs, carols []wire.ShareView
	var grants []wire.ShareItem
	for _, r := range []string{trm, trm2, trm3} {
		b, c := w.give(w.bob, r, "terminal.viewer"), w.give(carol, r, "terminal.viewer")
		bobs, carols, grants = append(bobs, b), append(carols, c), append(grants, item(b), item(c))
	}
	daves := w.give(dave, trm, "terminal.viewer")
	w.snap(append(grants, item(daves))...)
	for who, got := range map[string]map[string]int{"Bob": w.loop(w.bob, 10, bobs...), "Carol": w.loop(carol, 10, carols...)} {
		if got["rate_limited"] != 0 {
			t.Fatalf("%s's 30 requests: %v, want none rate limited", who, got)
		}
	}
	if r := dave.GuestConnection(daves.ID, w.m.ID, trm, "auto"); r.Error() != "rate_limited" {
		t.Errorf("the guests' 61st request in the minute: %d %s", r.Status, r.Body)
	}
	w.mayConnect("the owner", w.alice.Connections(w.m.ID, trm, "auto"))
}

func TestCallersWithoutAShareSpendNothingOfTheMachines(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	carol, _ := w.login("idp", cptest.Carol.Subject)
	dave, _ := w.login("other", cptest.Alice.Subject)
	erin, _ := w.login("other", cptest.Bob.Subject)
	erins := w.give(erin, trm, "terminal.viewer")
	w.snap(item(erins))
	invited, _ := w.invite(trm, "terminal.viewer", "")
	accepted, tok := w.invite(trm, "terminal.viewer", "")
	w.accept(carol, tok)
	for _, c := range []struct {
		who   string
		b     *cptest.Browser
		share wire.ShareView
		want  string
	}{
		{"an invitee who has not accepted", w.bob, invited, "not_found"},
		{"an invitee the owner has not confirmed", carol, accepted, "not_found"},
		{"an account with no share", dave, erins, "not_found"},
		{"a signed-out caller", w.h.NewBrowser(), erins, "unauthenticated"},
	} {
		if got := w.loop(c.b, 60, c.share); got[c.want] != 60 {
			t.Errorf("%s: %v, want 60 %s", c.who, got, c.want)
		}
		for range 60 {
			if r := c.b.Connections(w.m.ID, trm, "auto"); r.Error() != c.want {
				t.Fatalf("%s, as if the owner: %d %s, want %s", c.who, r.Status, r.Body, c.want)
			}
		}
	}
	w.mayConnect("the owner", w.alice.Connections(w.m.ID, trm, "auto"))
	w.mayConnect("a guest", erin.GuestConnection(erins.ID, w.m.ID, trm, "auto"))
}

func TestTheOwnersOwnLimitBindsTheOwnerAlone(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	s := w.share(trm, "terminal.viewer")
	for range 10 {
		for _, r := range []string{trm, trm2, trm3} {
			w.mayConnect("the owner within the limit", w.alice.Connections(w.m.ID, r, "auto"))
		}
	}
	if r := w.alice.Connections(w.m.ID, trm, "auto"); r.Error() != "rate_limited" {
		t.Errorf("the owner's 31st request in the minute: %d %s", r.Status, r.Body)
	}
	w.mayConnect("a guest", w.bob.GuestConnection(s.ID, w.m.ID, trm, "auto"))
}

// A count spent by a request another count refused would outlast that refusal.
func TestARefusedConnectIsCountedNowhere(t *testing.T) {
	start := time.Unix(1_800_000_000, 0)
	hub := func(t *testing.T) (allowed func(n int, user, resource string, at time.Duration) int) {
		h := live.New(live.Options{})
		return func(n int, user, resource string, at time.Duration) (ok int) {
			for range n {
				if h.AllowConnect(user, "m_shared", resource, turn.Shared, start.Add(at)) {
					ok++
				}
			}
			return ok
		}
	}
	want := func(t *testing.T, what string, got, want int) {
		t.Helper()
		if got != want {
			t.Errorf("%s: %d allowed, want %d", what, got, want)
		}
	}
	t.Run("refused by the machine's", func(t *testing.T) {
		allowed := hub(t)
		for _, r := range []string{trm, trm2, trm3} {
			want(t, "two guests' twenty on "+r, allowed(10, "bob", r, 0)+allowed(10, "carol", r, 0), 20)
		}
		want(t, "a third guest in the minute", allowed(live.ConnectsPerResource, "dave", trm, time.Second), 0)
		want(t, "the third guest once it is over", allowed(live.ConnectsPerResource, "dave", trm, time.Minute), live.ConnectsPerResource)
	})
	t.Run("refused by the person's", func(t *testing.T) {
		allowed := hub(t)
		for _, r := range []string{trm, trm2, trm3} {
			want(t, "ten on "+r, allowed(10, "bob", r, 0), 10)
		}
		want(t, "a fourth resource in the minute", allowed(live.ConnectsPerResource, "bob", app1, time.Second), 0)
		want(t, "another guest beside them", allowed(10, "carol", trm, time.Second), 10)
		want(t, "the fourth once it is over", allowed(live.ConnectsPerResource, "bob", app1, time.Minute), live.ConnectsPerResource)
	})
	t.Run("refused by the resource's", func(t *testing.T) {
		allowed := hub(t)
		want(t, "one resource", allowed(60, "bob", trm, 0), live.ConnectsPerResource)
		want(t, "his next one", allowed(10, "bob", trm2, 0), 10)
	})
}

func TestConnectsAtOnceStayWithinTheLimits(t *testing.T) {
	h, now := live.New(live.Options{}), time.Unix(1_800_000_000, 0)
	for round := range 300 {
		machine := fmt.Sprintf("m_%d", round)
		var allowed atomic.Int64
		var wg sync.WaitGroup
		begin := make(chan struct{})
		for i := range 80 {
			wg.Go(func() {
				<-begin
				if h.AllowConnect(fmt.Sprintf("u_%d_%d", round, i), machine, trm, turn.Shared, now) {
					allowed.Add(1)
				}
			})
		}
		close(begin)
		wg.Wait()
		if n := allowed.Load(); n != 60 {
			t.Fatalf("round %d: %d of 80 guests at once allowed, want 60", round, n)
		}
	}
}
