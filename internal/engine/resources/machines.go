// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"encoding/json"
	"log"
	"slices"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Proven is what the machine's lock has written down of the access the owner proved. It is asked in the
// write to the list, so its lock is taken after the list's and it reads the list by a snapshot alone.
type Proven interface {
	ShareListed(id string) bool
	// ShareLeft is whether an entry has yet to end on the machine's own clock, with Lock on or off.
	ShareLeft(id string) bool
	ShareGood(id string) bool
	// Over is whether an end has passed on the machine's own clock, which counts while Lock is on.
	Over(notAfter int64) bool
	// Passed is the end that access listed to notAfter came to by that clock, or zero.
	Passed(id string, notAfter int64) int64
	Shorten(id string, notAfter int64) error
	// InNetwork is the machines in the owner's network now, and none where that is not known.
	InNetwork() []lock.RosterMachine
}

type noLock struct{}

func (noLock) ShareListed(string) bool     { return false }
func (noLock) ShareLeft(string) bool       { return false }
func (noLock) ShareGood(string) bool       { return true }
func (noLock) Over(int64) bool             { return false }
func (noLock) Passed(string, int64) int64  { return 0 }
func (noLock) Shorten(string, int64) error { return nil }

func (noLock) InNetwork() []lock.RosterMachine { return nil }

func (m *Manager) SetProven(p Proven) {
	m.shMu.Lock()
	m.proven = p
	m.shMu.Unlock()
	m.cfg.Store.SetOwnClock(p.Passed)
}

func (m *Manager) theProven() Proven {
	m.shMu.Lock()
	defer m.shMu.Unlock()
	if m.proven == nil {
		return noLock{}
	}
	return m.proven
}

// MachineGrant is the grant under id for the machine that asks. The whole network's is that machine's by the key
// the network's list has for it now, and nobody's where the list has it not.
func (m *Manager) MachineGrant(id, machine string) (protocol.MachineGrant, bool) {
	held, ok := m.cfg.Store.MachineGrant(id)
	if !ok {
		return protocol.MachineGrant{}, false
	}
	g := held.Protocol()
	if held.Grantee.Kind == state.GranteeNetwork {
		who, listed := lock.MachineIn(m.theProven().InNetwork(), machine)
		if !listed {
			return protocol.MachineGrant{}, false
		}
		g.Machine, g.KeyVersion, g.KeyAlg, g.KeyID = who.ID, who.KeyVersion, who.KeyAlg, who.KeyID
	}
	return g, true
}

// Link is the service of another machine that this one holds under id.
func (m *Manager) Link(id string) (state.Link, bool) {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return state.Link{}, false
	}
	if i := st.FindLink(id); i >= 0 {
		return st.Links[i], true
	}
	return state.Link{}, false
}

// Links are the services of other machines that this one holds access to.
func (m *Manager) Links() []state.Link {
	if st := m.cfg.Store.Snapshot(); st != nil {
		return st.Links
	}
	return nil
}

// HasPort is whether an app or a service of this machine is at port.
func (m *Manager) HasPort(port int) bool {
	st := m.cfg.Store.Snapshot()
	return st != nil && st.HasPort(port)
}

// MachineAccess is the end of the grant or the link this machine holds under id, and the end that had passed on
// the machine's own clock when it was last given, or zero.
func (m *Manager) MachineAccess(id string) (notAfter, after int64, held bool) {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return 0, 0, false
	}
	if i := st.FindMachineGrant(id); i >= 0 {
		return st.MachineGrants[i].NotAfter.UnixMilli(), st.MachineGrants[i].After, true
	}
	if i := st.FindLink(id); i >= 0 {
		return st.Links[i].NotAfter.UnixMilli(), st.Links[i].After, true
	}
	return 0, 0, false
}

func (m *Manager) AccessRev() string {
	if st := m.cfg.Store.Snapshot(); st != nil {
		return st.AccessRev
	}
	return ""
}

func (m *Manager) RevokeMachineGrants(ids []string) error {
	err := m.update(func(st *state.State) error {
		st.RevokeMachineGrants(ids)
		return nil
	})
	outcome := resource.OpSucceeded
	if err != nil {
		outcome = resource.OpFailed
	}
	for _, id := range ids {
		m.journal(state.Entry{Event: "machine access", Action: "revoked", Outcome: string(outcome), Detail: id})
	}
	return err
}

func refusal(code resource.Code, message string) *resource.Error {
	return resource.Errorf(code, message, "")
}

// The rules of the five operations, each in the write to the list that it makes or refuses.
type access struct {
	proven Proven
	self   string
	now    time.Time
	op     resource.Operation
}

func (a access) end(ms int64) (time.Time, *resource.Error) {
	end := time.UnixMilli(ms).UTC()
	switch {
	case !end.After(a.now) || a.proven.Over(ms):
		return end, refusal(resource.ErrInvalidArgument, "not_after has passed")
	case end.Sub(a.now) > protocol.MaxShareLifetime:
		return end, refusal(resource.ErrInvalidArgument, "not_after is too far ahead")
	}
	return end, nil
}

func (a access) pinned(p wire.LinkedMachine) (state.PinnedMachine, *resource.Error) {
	out := state.PinnedMachine(p)
	switch {
	case p.Machine == a.self:
		return out, refusal(resource.ErrInvalidArgument, "that is this machine")
	case !out.Valid():
		return out, refusal(resource.ErrInvalidArgument, "not a machine's key that this one can check")
	}
	return out, nil
}

func (a access) host(p wire.LinkedMachine) (state.PinnedMachine, *resource.Error) {
	out := state.PinnedMachine(p)
	if !out.Listed() {
		return a.pinned(p)
	}
	if _, ok := lock.MachineIn(a.proven.InNetwork(), p.Machine); !ok || p.Machine == a.self {
		return out, refusal(resource.ErrInvalidArgument, "no key is given for a machine that is not another in this one's network")
	}
	return out, nil
}

func (a access) grantee(g wire.MachineGrantee) (state.MachineGrantee, *resource.Error) {
	switch g.Kind {
	case state.GranteeMachine:
		who, e := a.pinned(g.LinkedMachine)
		return state.MachineGrantee{Kind: g.Kind, PinnedMachine: who}, e
	case state.GranteeNetwork:
		return state.MachineGrantee{Kind: g.Kind}, nil
	}
	return state.MachineGrantee{}, refusal(resource.ErrInvalidArgument, "access is for a machine or for the network")
}

var errAccessChanged = refusal(resource.ErrChanged, "the access on this machine changed since: look again")

func (a access) grant(st *state.State, d *wire.LinkGrantArgs) *resource.Error {
	if d.Rev != st.AccessRev {
		return errAccessChanged
	}
	who, e := a.grantee(d.Grantee)
	if e != nil {
		return e
	}
	end, e := a.end(d.NotAfter)
	switch {
	case e != nil:
		return e
	case !protocol.ValidMachineGrantID(d.GrantID):
		return refusal(resource.ErrInvalidArgument, "bad access id")
	case st.FindMachineGrant(d.GrantID) >= 0 || st.FindLink(d.GrantID) >= 0 || a.proven.ShareListed(d.GrantID):
		return refusal(resource.ErrInvalidArgument, "the access id is in use")
	case len(st.MachineGrants) >= state.MaxMachineGrants:
		return refusal(resource.ErrTooLarge, "too many machines have access")
	}
	st.MachineGrants = append(st.MachineGrants, state.MachineGrant{ID: d.GrantID, Resource: a.op.Target.ID,
		Grantee: who, NotAfter: end, Display: d.Display, OpID: a.op.ID, CreatedAt: a.now})
	return nil
}

func (a access) renew(st *state.State, d *wire.LinkRenewArgs) *resource.Error {
	if d.Rev != st.AccessRev {
		return errAccessChanged
	}
	i := st.FindMachineGrant(d.GrantID)
	if i < 0 || st.MachineGrants[i].Resource != a.op.Target.ID || !st.MachineGrants[i].NotAfter.After(a.now) ||
		a.proven.Over(st.MachineGrants[i].NotAfter.UnixMilli()) {
		return refusal(resource.ErrInvalidArgument, "there is no such access, or it has ended")
	}
	g := &st.MachineGrants[i]
	good := a.proven.ShareGood(d.GrantID)
	if !good && !d.Keep {
		return refusal(resource.ErrInvalidArgument, "Lock ended this access: keep it first")
	}
	if good && d.NotAfter <= g.NotAfter.UnixMilli() {
		return nil
	}
	end, e := a.end(d.NotAfter)
	if e != nil {
		return e
	}
	g.NotAfter, g.After = end, g.Passed
	return nil
}

func (a access) set(st *state.State, d *wire.LinkSetArgs) *resource.Error {
	if d.Rev != st.AccessRev {
		return errAccessChanged
	}
	host, e := a.host(d.Host)
	if e != nil {
		return e
	}
	end, e := a.end(d.NotAfter)
	if e != nil {
		return e
	}
	next := state.Link{ID: d.LinkID, Host: host, Resource: d.Resource, Name: d.Name, MachineName: d.MachineName,
		NotAfter: end, OpID: a.op.ID, CreatedAt: a.now}
	if d.Listen != nil {
		next.Listen = &state.Listen{Port: d.Listen.Port, Kind: d.Listen.Kind}
	}
	at := st.FindLink(d.LinkID)
	if st.FindMachineGrant(d.LinkID) >= 0 || at < 0 && a.proven.ShareLeft(d.LinkID) {
		return refusal(resource.ErrInvalidArgument, "the access id is in use")
	}
	altered, had := false, len(st.Links)
	if at >= 0 {
		was := st.Links[at]
		good := a.proven.ShareGood(was.ID)
		if good && (was.Host != host || was.Resource != d.Resource) {
			return refusal(resource.ErrInvalidArgument, "the access id is in use")
		}
		altered = !was.Same(next) || good && end.Before(was.NotAfter)
		next.After = was.Passed
	} else {
		// The entry of a row that went, which has ended too.
		next.After = a.proven.Passed(d.LinkID, d.NotAfter)
	}
	for _, l := range st.Links {
		if l.ID == d.LinkID || l.MachineName != d.MachineName || !a.proven.ShareGood(l.ID) {
			continue
		}
		if l.Name == d.Name || l.Host.Machine != host.Machine {
			return refusal(resource.ErrNameTaken, "that name is used for another")
		}
	}
	// What Lock has ended holds neither its ID nor its names.
	st.Links = slices.DeleteFunc(st.Links, func(l state.Link) bool {
		return l.ID != d.LinkID && l.MachineName == d.MachineName && l.Name == d.Name
	})
	altered = altered || len(st.Links) < had
	at = st.FindLink(d.LinkID)
	// Whoever may reach what is at a port of this machine would reach the other machine's there. One that this
	// access has already may stay, so that its end can be brought nearer. What Lock has ended has none.
	named := func(l state.Link) bool {
		return l.Listen != nil && l.Listen.Port == d.Listen.Port && a.proven.ShareGood(l.ID)
	}
	if d.Listen != nil && (at < 0 || !named(st.Links[at])) &&
		(st.HasPort(d.Listen.Port) || slices.ContainsFunc(st.Links, func(l state.Link) bool {
			return l.ID != d.LinkID && named(l)
		})) {
		return refusal(resource.ErrInvalidArgument, "port in use")
	}
	if at >= 0 {
		// Before the list has the earlier end, so that a write that fails leaves the earlier of the two.
		if err := a.proven.Shorten(d.LinkID, d.NotAfter); err != nil {
			return refusal(resource.ErrStateUnavailable, "the machine could not write the earlier end, so nothing changed")
		}
		st.Links[at] = next
	} else {
		if len(st.Links) >= state.MaxLinks {
			return refusal(resource.ErrTooLarge, "this machine has access to too many services")
		}
		st.Links = append(st.Links, next)
	}
	if altered {
		st.NewAccessRev()
	}
	return nil
}

func (m *Manager) changeAccess(op resource.Operation, d args, rawArgs json.RawMessage, refuse func(*resource.Error) Outcome) Outcome {
	a := access{proven: m.theProven(), self: m.cfg.MachineID, op: op}
	if op.Kind != resource.OpLinkRevoke && op.Kind != resource.OpLinkRemove {
		now, ok := m.cfg.CPNow()
		if !ok {
			m.opMu.Unlock()
			return Outcome{Key: op.Key, State: resource.OpFailed, Rev: m.AccessRev(), Error: refusal(resource.ErrUnavailable, "no control-plane time")}
		}
		a.now = now.UTC()
	}
	done := op
	done.State, done.FinishedAt = resource.OpSucceeded, &op.CreatedAt
	var no *resource.Error
	rev := ""
	err := m.update(func(st *state.State) error {
		switch op.Kind {
		case resource.OpLinkGrant:
			no = a.grant(st, d.lg)
		case resource.OpLinkRenew:
			no = a.renew(st, d.ln)
		case resource.OpLinkSet:
			no = a.set(st, d.ls)
		case resource.OpLinkRevoke:
			st.RevokeMachineGrants([]string{d.lv.GrantID})
		case resource.OpLinkRemove:
			st.RemoveLink(d.lm.LinkID)
		}
		rev = st.AccessRev
		if no != nil {
			return no
		}
		st.Operations = append(st.Operations, done)
		st.CapOperations(resource.MaxFinishedOps, resource.MaxRefusedOps)
		return nil
	})
	if no != nil {
		o := refuse(no)
		o.Rev = rev
		return o
	}
	m.opMu.Unlock()
	if err != nil {
		return Outcome{Key: op.Key, State: resource.OpFailed, Rev: m.AccessRev(), Error: resource.AsError(err)}
	}
	m.journalOp(done, rawArgs)
	log.Printf("resources: %s %s %s: %s", done.Kind, done.ID, done.Target.ID, done.State)
	o := outcomeOf(done)
	o.Rev = rev
	return o
}

func machineGrantItems(st *state.State) []wire.MachineGrantItem {
	out := make([]wire.MachineGrantItem, 0, len(st.MachineGrants))
	for _, g := range st.MachineGrants {
		out = append(out, wire.MachineGrantItem{ID: g.ID, Resource: g.Resource,
			Grantee: wire.MachineGrantee{Kind: g.Grantee.Kind, LinkedMachine: wire.LinkedMachine(g.Grantee.PinnedMachine)}, NotAfter: g.NotAfter.UnixMilli()})
	}
	return out
}

// NamedLink has its name beside the item and in the clear: the item's is for the sealed one.
type NamedLink struct {
	Item wire.LinkItem
	Name string
}

func namedLinks(st *state.State) []NamedLink {
	out := make([]NamedLink, 0, len(st.Links))
	for _, l := range st.Links {
		it := wire.LinkItem{ID: l.ID, Host: wire.LinkedMachine(l.Host), Resource: l.Resource, NotAfter: l.NotAfter.UnixMilli()}
		if l.Listen != nil {
			it.Listen = &wire.Listen{Port: l.Listen.Port, Kind: l.Listen.Kind}
		}
		out = append(out, NamedLink{Item: it, Name: protocol.LinkName(l.MachineName, l.Name)})
	}
	return out
}
