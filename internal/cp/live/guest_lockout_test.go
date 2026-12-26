// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"net/http"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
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
