// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"fmt"
	"maps"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (r *linkRig) at(kind protocol.Action, target protocol.Ref, args string) made {
	r.t.Helper()
	r.keys++
	return r.makesAt(fmt.Sprintf("key-%d", r.keys), kind, target, args)
}

func (r *linkRig) serviceCreate(name string) made {
	return r.at(protocol.ActServiceCreate, protocol.Ref{Kind: protocol.KindMachine, ID: testMachine}, fmt.Sprintf(`{"label":%q,"port":6379}`, name))
}

func (r *linkRig) serviceRename(id, name string) made {
	return r.at(protocol.ActServiceRename, protocol.Ref{Kind: protocol.KindService, ID: id}, fmt.Sprintf(`{"label":%q}`, name))
}

func (r *linkRig) serviceDelete(id string) made {
	return r.at(protocol.ActServiceDelete, protocol.Ref{Kind: protocol.KindService, ID: id}, `{}`)
}

func (r *linkRig) grantAt(service, id string) made {
	return r.at(protocol.ActLinkGrant, protocol.Ref{Kind: protocol.KindService, ID: service}, r.device.grantArgs(r.res.AccessRev(), id, r.hour()))
}

// services are the names by ID.
func (r *linkRig) services() map[string]string {
	r.res.mu.Lock()
	st := r.res.store.Snapshot()
	r.res.mu.Unlock()
	out := map[string]string{}
	for _, row := range st.Resources {
		if row.Service != nil {
			out[row.Ref.ID] = row.Label
		}
	}
	return out
}

func (r *linkRig) succeeds(m made) wire.OperationReply {
	r.t.Helper()
	a := r.deliver(m)
	if a.State != "succeeded" || a.Target == nil {
		r.t.Fatalf("%s: %+v %+v", m.kind, a, a.Error)
	}
	return a
}

func TestADeletedServiceTakesItsAccessWithIt(t *testing.T) {
	bothWays(t, func(t *testing.T, locked bool) {
		r := newLinkRig(t, locked, harnessOpts{})
		redis := r.succeeds(r.serviceCreate("redis")).Target.ID
		r.does(r.grant(linkID, r.hour()))
		r.does(r.grant(otherLinkID, r.hour()))
		r.does(r.grantAt(redis, thirdLinkID))
		one, two := r.establish(r.device.asks(linkID)), r.establish(r.device.asks(otherLinkID))
		stays := r.establish(r.device.asksAt(redis, thirdLinkID))
		late, lateElsewhere := r.renew(linkID, r.hour(), false), r.at(protocol.ActLinkGrant, protocol.Ref{Kind: protocol.KindService, ID: redis}, r.device.grantArgs(r.res.AccessRev(), aLinkID, r.hour()))

		r.succeeds(r.serviceDelete(svcA))
		r.expectClosed(one.cid)
		r.expectClosed(two.cid)
		if r.engine.conn(stays.cid) == nil {
			t.Error("the connection to the other service ended")
		} else if _, live := r.engine.conn(stays.cid).lease.Grant(); !live {
			t.Error("the connection to the other service has no lease")
		}
		if got := r.services(); !maps.Equal(got, map[string]string{redis: "redis"}) {
			t.Errorf("the services are %v", got)
		}
		if rep := r.askMachines(); len(rep.MachineGrants) != 1 || rep.MachineGrants[0].ID != thirdLinkID || rep.MachineGrants[0].Resource != redis {
			t.Errorf("reported %+v", rep.MachineGrants)
		}
		for id, there := range map[string]bool{linkID: false, otherLinkID: false, thirdLinkID: locked} {
			if got := r.engine.gate.ShareListed(id); got != there {
				t.Errorf("%s has an entry in the lock file: %t, want %t", id, got, there)
			}
		}
		r.refuses("a renewal made before", late, "not_found")
		r.refuses("a grant on the other made before", lateElsewhere, "changed")
		if e := r.expectConnError(r.newBrowser(r.device.asks(linkID)).cid); e.Code != "rejected" {
			t.Errorf("the machine again: %+v", e)
		}
	})
}

// With Lock on a service is made, renamed and deleted by who has a pass, and not by the control plane.
func TestUnderLockTheServicesAreTheOwnersAlone(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, true, harnessOpts{})
	r.does(r.grant(linkID, r.hour()))
	held := r.lists()
	for _, m := range []made{r.serviceCreate("redis"), r.serviceRename(svcA, "redis"), r.serviceDelete(svcA)} {
		m.shown = "AA"
		req := r.sends(m)
		if res := r.result(req.ID); !r.refusedClear(res) || res.Lock != "pass_required" {
			t.Errorf("%s without a proof: %+v", m.kind, res)
		}
	}
	if got := r.services(); !maps.Equal(got, map[string]string{svcA: "postgres"}) || r.lists() != held {
		t.Errorf("the services are %v, and the lists went from %s to %s", got, held, r.lists())
	}
}

func TestAServicesNameIsSealedInTheInventory(t *testing.T) {
	parallel(t)
	r := newLinkRig(t, false, harnessOpts{})
	id := r.succeeds(r.serviceCreate("ledger")).Target.ID
	named := func(want string) func(*wire.InventorySnapshot) bool {
		return func(m *wire.InventorySnapshot) bool {
			for _, it := range m.Resources {
				if it.Ref != (wire.Ref{Kind: "service", ID: id}) {
					continue
				}
				if it.Label != "Service" || it.Upstream == nil || it.Upstream.Port != 6379 || it.Reachability != "" || it.Published != nil {
					t.Errorf("listed as %+v", it)
				}
				got, err := r.engine.names.current().Open(protocol.NameService, id, it.Name)
				return err == nil && got == want
			}
			return false
		}
	}
	r.snapshot(named("ledger"))
	r.succeeds(r.serviceRename(id, "payroll"))
	r.snapshot(named("payroll"))
	r.cp.mu.Lock()
	defer r.cp.mu.Unlock()
	for _, b := range r.cp.received {
		if s := string(b); strings.Contains(s, "ledger") || strings.Contains(s, "payroll") {
			t.Errorf("a name went out in the clear: %s", s)
		}
	}
}
