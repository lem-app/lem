// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	access      = "mgr_01J00000000000000000000001"
	otherAccess = "mgr_01J00000000000000000000002"
)

// has makes these the machine's own list.
func (r *rig) has(ids ...string) {
	r.g.ListedBy(func(id string) bool { return slices.Contains(ids, id) })
}

func (r *rig) proves(id string, life time.Duration) error {
	return r.g.Shared(id, r.now.Add(life).UnixMilli(), r.g.epoch)
}

func TestAnEntryOfAMachinesAccessGoesWithItsRow(t *testing.T) {
	r := newRig(t)
	if err := errors.Join(r.proves(access, time.Hour), r.g.Withdrawn()); err != nil {
		t.Errorf("with Lock never on: %v", err)
	}
	if _, err := os.Stat(filepath.Join(r.dir.Path(), File)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("a machine that never had a lock got a file of one: %v", err)
	}
	r.turnOn()
	if err := r.proves(access, time.Hour); !errors.Is(err, errShare) || r.g.ShareListed(access) {
		t.Errorf("one with no row was written down: %v", err)
	}
	r.has(access, otherAccess)
	if err := errors.Join(r.proves(access, time.Hour), r.proves(otherAccess, time.Hour), r.proves(share, time.Hour)); err != nil {
		t.Fatal(err)
	}
	r.has(otherAccess)
	if err := r.proves(share, 2*time.Hour); err != nil {
		t.Fatal(err)
	}
	if r.g.ShareListed(access) || !r.g.ShareGood(otherAccess) || !r.g.ShareGood(share) {
		t.Errorf("after the next write: %v", r.g.content.Shares)
	}
	r.has()
	if err := r.g.Withdrawn(); err != nil {
		t.Fatal(err)
	}
	if r.g.ShareListed(otherAccess) || !r.g.ShareGood(share) {
		t.Errorf("after it was withdrawn: %v", r.g.content.Shares)
	}
}

// A share that ended is never proved again. A machine's access may be, by what was asked for since.
func TestAMachinesAccessThatEndedMayBeProvedAgain(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.has(access)
	if err := r.proves(access, time.Hour); err != nil {
		t.Fatal(err)
	}
	r.now = r.now.Add(time.Hour)
	if r.g.ShareGood(access) || !r.g.Over(r.now.UnixMilli()) || r.g.Over(r.now.Add(time.Second).UnixMilli()) {
		t.Error("its end by the machine's own clock is not its end")
	}
	r.lock.Grant(r.passkey, r.browser, r.now, time.Hour)
	later := r.now.Add(time.Hour).UnixMilli()
	for _, renews := range []bool{false, true} {
		if err := r.g.AccessGiven(access, later, 0, r.g.epoch, renews); !errors.Is(err, errShare) || r.g.ShareGood(access) {
			t.Errorf("asked for before its end, a renewal %t: %v", renews, err)
		}
	}
	if err := r.g.AccessGiven(access, later, r.now.UnixMilli(), r.g.epoch, true); err != nil || !r.g.ShareGood(access) {
		t.Errorf("proved again: %v", err)
	}
	old := r.g.epoch
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.NewEpoch))
	if r.g.ShareGood(access) {
		t.Error("it outlived the epoch it was proved in")
	}
	if err := r.g.Shared(access, r.now.Add(time.Hour).UnixMilli(), old); !errors.Is(err, errShare) {
		t.Errorf("proved under the epoch before: %v", err)
	}
}

// An entry whose row went is used up at its end by the machine's own clock, once Lock is off again too.
func TestAnEntryIsLeftUntilItsEnd(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.has(access)
	if err := r.proves(access, time.Hour); err != nil {
		t.Fatal(err)
	}
	r.has()
	if !r.g.ShareLeft(access) || r.g.ShareLeft(otherAccess) {
		t.Error("before its end")
	}
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.TurnOff))
	if !r.g.ShareLeft(access) {
		t.Error("before its end, with Lock off")
	}
	r.now = r.now.Add(time.Hour)
	if r.g.ShareLeft(access) {
		t.Error("at its end, with Lock off")
	}
}

// Of three long lists what lets somebody in goes first, and each that was cut says so.
func TestAReportOfTheMachinesAccessSaysWhatItCut(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	id := func(i int) string { return fmt.Sprintf("mgr_01J0000000000000000001%04d", i) }
	good := []string{id(255), id(1255)}
	r.has(good...)
	for _, g := range good {
		if err := r.proves(g, time.Hour); err != nil {
			t.Fatal(err)
		}
	}
	host := wire.PinnedMachine{Machine: "m_01J00000000000000000000001", KeyVersion: 1, Alg: "Ed25519", KeyID: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}
	name := protocol.EncodeBase64URL(make([]byte, protocol.SealedNameLen))
	held := &MachineAccess{}
	for i := range 256 {
		held.Grants = append(held.Grants, wire.LockMachineGrant{MachineGrantItem: wire.MachineGrantItem{ID: id(i), Resource: "svc_01J00000000000000000000001",
			Grantee: wire.MachineGrantee{Kind: "machine", PinnedMachine: host}, NotAfter: 1}})
		held.Links = append(held.Links, wire.LockMachineLink{LinkItem: wire.LinkItem{ID: id(1000 + i), Host: host, Resource: "svc_01J00000000000000000000001",
			Name: name, Listen: &wire.Listen{Port: 20000 + i, Kind: "tcp"}, NotAfter: 1}})
	}
	report := func(m *MachineAccess) (rep wire.LockReport) {
		t.Helper()
		b, err := r.g.Report(1, "", []wire.LockShare{}, false, m, RosterAnswer{})
		if err != nil || json.Unmarshal(b, &rep) != nil {
			t.Fatalf("%s %v", b, err)
		}
		return rep
	}
	rep := report(held)
	if rep.More || rep.SharesCut || !rep.LinksCut || len(rep.MachineGrants) == 0 || len(rep.Links) == 0 || len(rep.Links) == 256 {
		t.Fatalf("%d grants, cut %t; %d links, cut %t", len(rep.MachineGrants), rep.MachineGrantsCut, len(rep.Links), rep.LinksCut)
	}
	end := r.now.Add(time.Hour).UnixMilli()
	if g := rep.MachineGrants[0]; g.ID != good[0] || g.Ended || g.NotAfter != end {
		t.Errorf("first of the grants: %+v", g)
	}
	if l := rep.Links[0]; l.ID != good[1] || l.Ended || l.NotAfter != end || l.Listen == nil || l.Listen.Port != 20255 || l.Name != name {
		t.Errorf("first of the links: %+v", l)
	}
	if !rep.MachineGrants[1].Ended {
		t.Errorf("one that was never proved lets somebody in: %+v", rep.MachineGrants[1])
	}
	if rep := report(&MachineAccess{}); rep.MachineGrants == nil || rep.Links == nil || rep.MachineGrantsCut || rep.LinksCut {
		t.Errorf("a machine that has none says %+v", rep)
	}
	if rep := report(nil); rep.MachineGrants != nil || rep.Links != nil {
		t.Errorf("one that was not asked says %+v", rep)
	}
}
