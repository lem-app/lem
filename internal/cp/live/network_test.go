// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (w *mworld) toAll(id, service string) wire.MachineGrantItem {
	return wire.MachineGrantItem{ID: id, Resource: service, NotAfter: w.h.Clock.Now().Add(24 * time.Hour).UnixMilli(),
		Grantee: wire.MachineGrantee{Kind: wire.GranteeNetwork}}
}

func TestAccessForTheNetworkIsForEachOfTheOwnersMachines(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	stranger := w.h.NewBrowser()
	stranger.Login("idp", cptest.Bob.Subject)
	theirs := w.machine(stranger, "192.0.2.13")
	w.list(w.devbox, w.toAll(grant, svc))
	if e := w.refused(theirs, w.ask(theirs, w.devbox.ID, svc, grant, "auto")); e.Code != "not_found" {
		t.Errorf("another account's machine: %q", e.Code)
	}
	if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc2, grant, "auto")); e.Code != "not_found" {
		t.Errorf("another service: %q", e.Code)
	}
	stood := w.established()
	later := w.machine(w.owner, "192.0.2.12")
	pc := w.asked(later, w.ask(later, w.devbox.ID, svc, grant, "auto"))
	w.post(w.owner, revokePath(later.ID), http.StatusNoContent)
	w.ended(pc, "the machine was removed")

	over := w.toAll(grant, svc)
	over.NotAfter = w.h.Clock.Now().UnixMilli()
	w.list(w.devbox, over)
	w.told(w.laptop, stood, "revoked")
	if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc, grant, "auto")); e.Code != "not_found" {
		t.Errorf("access that ended: %q", e.Code)
	}
}

// networkWorld is an mworld whose devbox has Lock on.
func networkWorld(t *testing.T) (*mworld, *copyWorld, *copyMachine) {
	t.Helper()
	c := rosterWorldOf(t, withTURN, noLeaseRounds)
	d, l := c.rosterMachine(c.alice), c.rosterMachine(c.alice)
	l.hasNoLock()
	w := &mworld{t: t, h: c.h, owner: c.alice, devbox: &mach{Machine: d.Machine, ctl: d.ctl}, laptop: &mach{Machine: l.Machine, ctl: l.ctl}}
	d.joins(c.lock)
	w.list(w.laptop)
	w.list(w.devbox, w.toAll(grant, svc))
	return w, c, d
}

func inOrder(ms []lock.RosterMachine) []lock.RosterMachine {
	return slices.SortedFunc(slices.Values(ms), func(a, b lock.RosterMachine) int { return strings.Compare(a.ID, b.ID) })
}

// The machine with the service judges. The control plane arranges nothing that it can tell will be refused, and
// where it cannot tell it leaves the answer to the machine.
func TestAMachineThatTheOwnersListLacksIsNotPutThrough(t *testing.T) {
	parallel(t)
	w, c, d := networkWorld(t)
	refused := func(what string) {
		t.Helper()
		if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc, grant, "auto")); e.Code != "not_found" {
			t.Errorf("%s: %q", what, e.Code)
		}
	}
	// Its report is of all it holds, and one from waiting for its answers holds nothing.
	opensTo := func(g wire.MachineGrantItem) {
		t.Helper()
		w.devbox.seq = c.seq
		w.list(w.devbox, g)
		c.seq = w.devbox.seq
	}
	refused("the machine has no list")

	both := listOf(d.ID, w.laptop.ID)
	one := c.lock.Roster(c.key, 1, inOrder(both)...)
	d.spreads(c.lock, lock.Signed{}, one)
	opensTo(w.toAll(grant, svc))
	stands := w.established()

	without := c.lock.Roster(c.key, 2, listOf(d.ID)...)
	d.goesBy(c.lock, 1, without)
	d.isAskedForRoster(c.lock, one)
	opensTo(w.toAll(grant, svc))
	beside := w.opened()

	d.handsRoster(without)
	opensTo(w.toAll(grant, svc))
	refused("the list lacks it")
	w.h.Core.Hub.ExtendLeases()
	w.ended(stands, "at the next lease")
	w.ended(beside, "at the next lease")
	for range 2 {
		if v := cptest.Expect[wire.PeerClosed](t, w.laptop.ctl, wait); v.Reason != "revoked" {
			t.Errorf("told %+v", v)
		}
	}

	other := listOf(d.ID, w.laptop.ID)
	other[1].KeyVersion = 2
	rekeyed := c.lock.Roster(c.key, 3, inOrder(other)...)
	d.goesBy(c.lock, 1, rekeyed)
	d.handsRoster(rekeyed)
	opensTo(w.toAll(grant, svc))
	refused("the list has another version of its key")

	opensTo(w.access(grant, svc, w.laptop))
	w.opened()
}
