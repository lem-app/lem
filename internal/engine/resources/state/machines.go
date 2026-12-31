// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package state

import (
	"slices"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// Of each: the machines this one gives access to its services, and the services of others it uses.
const (
	MaxMachineGrants = 256
	MaxLinks         = 256
)

type ServiceRecord struct {
	Spec resource.AppSpec     `json:"spec"`
	Pin  resource.ListenerPin `json:"listener_uid"`
}

// A machine by its key, whose label and ID the owner gave.
type PinnedMachine struct {
	Machine    string `json:"machine,omitempty"`
	KeyVersion uint32 `json:"key_version,omitempty"`
	Alg        string `json:"alg,omitempty"`
	KeyID      string `json:"key_id,omitempty"`
}

// Valid also refuses a label this release does not implement: no key could prove itself under it,
// and the record would say what is not so.
func (p PinnedMachine) Valid() bool {
	_, ok := p.Key()
	return ok && validMachine(p.Machine) && p.KeyVersion != 0 && p.Alg == protocol.KeyAlgEd25519
}

// Listed is whether the machine is held to the key that the network's list has for it, for none is here.
func (p PinnedMachine) Listed() bool {
	return validMachine(p.Machine) && p == PinnedMachine{Machine: p.Machine}
}

func validMachine(id string) bool { return id != "" && len(id) <= 255 }

func (p PinnedMachine) Key() (id protocol.KeyID, ok bool) {
	b, err := protocol.DecodeBase64URL(p.KeyID)
	if err != nil || len(b) != len(id) {
		return id, false
	}
	return protocol.KeyID(b), true
}

const (
	GranteeMachine = "machine"
	// Every machine in the owner's network at the moment of use, so the grant names none.
	GranteeNetwork = "network"
)

type MachineGrantee struct {
	Kind string `json:"kind"`
	PinnedMachine
}

type MachineGrant struct {
	ID        string         `json:"id"`
	Resource  string         `json:"resource"`
	Grantee   MachineGrantee `json:"grantee"`
	NotAfter  time.Time      `json:"not_after"`
	Display   string         `json:"display"`
	OpID      string         `json:"op_id"`
	CreatedAt time.Time      `json:"created_at"`
	// The end that was seen to pass on the machine's own clock.
	Passed int64 `json:"-"`
	// What Passed was when the access was last given: the owner had been shown that end.
	After int64 `json:"-"`
}

// Protocol names no machine where the grant is the whole network's.
func (g MachineGrant) Protocol() protocol.MachineGrant {
	id, _ := g.Grantee.Key()
	return protocol.MachineGrant{ID: g.ID, Machine: g.Grantee.Machine, KeyVersion: g.Grantee.KeyVersion, KeyAlg: g.Grantee.Alg,
		KeyID: id, Resource: protocol.Ref{Kind: resource.KindService, ID: g.Resource}, NotAfter: g.NotAfter}
}

type Listen struct {
	Port int    `json:"port"`
	Kind string `json:"kind"`
}

// The other half of a grant, at the machine that uses it: which machine it trusts for the service.
type Link struct {
	ID          string        `json:"id"`
	Host        PinnedMachine `json:"host"`
	Resource    string        `json:"resource"`
	Name        string        `json:"name"`
	MachineName string        `json:"machine_name"`
	Listen      *Listen       `json:"listen,omitempty"`
	NotAfter    time.Time     `json:"not_after"`
	OpID        string        `json:"op_id"`
	CreatedAt   time.Time     `json:"created_at"`
	// As a MachineGrant's.
	Passed int64 `json:"-"`
	After  int64 `json:"-"`
}

// Same is whether o differs from l in its end alone.
func (l Link) Same(o Link) bool {
	sameListen := l.Listen == nil && o.Listen == nil || l.Listen != nil && o.Listen != nil && *l.Listen == *o.Listen
	return sameListen && l.Host == o.Host && l.Resource == o.Resource && l.Name == o.Name && l.MachineName == o.MachineName
}

func validService(id string) bool {
	return resource.ValidRef(resource.Ref{Kind: resource.KindService, ID: id})
}

func (g MachineGrantee) valid() bool {
	return g.Kind == GranteeMachine && g.Valid() || g == MachineGrantee{Kind: GranteeNetwork}
}

func validMachineGrant(g MachineGrant) bool {
	return protocol.ValidMachineGrantID(g.ID) && validService(g.Resource) && g.Grantee.valid() && !g.NotAfter.IsZero()
}

func validLink(l Link) bool {
	return protocol.ValidMachineGrantID(l.ID) && validService(l.Resource) && (l.Host.Valid() || l.Host.Listed()) && !l.NotAfter.IsZero() &&
		resource.ValidTypedName(l.Name) && resource.ValidTypedName(l.MachineName) &&
		(l.Listen == nil || l.Listen.Port >= 1024 && l.Listen.Port <= 65535 && (l.Listen.Kind == "tcp" || l.Listen.Kind == "http"))
}

func (st *State) FindMachineGrant(id string) int {
	return slices.IndexFunc(st.MachineGrants, func(g MachineGrant) bool { return g.ID == id })
}

func (st *State) FindLink(id string) int {
	return slices.IndexFunc(st.Links, func(l Link) bool { return l.ID == id })
}

// HasPort is whether an app or a service of this machine is at port.
func (st *State) HasPort(port int) bool {
	return slices.ContainsFunc(st.Resources, func(r Resource) bool {
		return r.App != nil && int(r.App.Spec.Upstream.Addr.Port()) == port || r.Service != nil && int(r.Service.Spec.Upstream.Addr.Port()) == port
	})
}

// NewAccessRev has nothing that was sealed before now add or change anything.
func (st *State) NewAccessRev() { st.AccessRev = random16() }

// RevokeMachineGrants replaces the revision for an ID that is not held too: the operation that
// grants it may be held back.
func (st *State) RevokeMachineGrants(ids []string) {
	st.MachineGrants = slices.DeleteFunc(st.MachineGrants, func(g MachineGrant) bool { return slices.Contains(ids, g.ID) })
	st.NewAccessRev()
}

func (st *State) RemoveLink(id string) {
	st.Links = slices.DeleteFunc(st.Links, func(l Link) bool { return l.ID == id })
	st.NewAccessRev()
}

type clocks struct {
	// Zero while the control plane has given no time.
	cpNow time.Time
	// Nil while nothing goes by the machine's own clock.
	passed func(id string, notAfter int64) int64
}

func (c clocks) dropped(end time.Time) bool { return !c.cpNow.IsZero() && !end.After(c.cpNow) }

func (c clocks) ended(id string, end time.Time) int64 {
	if c.passed == nil {
		return 0
	}
	return c.passed(id, end.UnixMilli())
}

func (c clocks) due(id string, end time.Time, passed int64) bool {
	return c.dropped(end) || c.ended(id, end) != passed
}

func (st *State) machinesDue(c clocks) bool {
	return slices.ContainsFunc(st.MachineGrants, func(g MachineGrant) bool { return c.due(g.ID, g.NotAfter, g.Passed) }) ||
		slices.ContainsFunc(st.Links, func(l Link) bool { return c.due(l.ID, l.NotAfter, l.Passed) })
}

// endMachines drops what has ended by the control plane's time. What has by the machine's own clock stays, for
// its owner to see, and is marked. Either clock may go back, so each is a taking away like any other.
func (st *State) endMachines(c clocks) (ended bool) {
	had := len(st.MachineGrants) + len(st.Links)
	st.MachineGrants = slices.DeleteFunc(st.MachineGrants, func(g MachineGrant) bool { return c.dropped(g.NotAfter) })
	st.Links = slices.DeleteFunc(st.Links, func(l Link) bool { return c.dropped(l.NotAfter) })
	ended = len(st.MachineGrants)+len(st.Links) < had
	mark := func(id string, end time.Time, passed *int64) {
		was := *passed
		*passed = c.ended(id, end)
		ended = ended || *passed != 0 && *passed != was
	}
	for i := range st.MachineGrants {
		mark(st.MachineGrants[i].ID, st.MachineGrants[i].NotAfter, &st.MachineGrants[i].Passed)
	}
	for i := range st.Links {
		mark(st.Links[i].ID, st.Links[i].NotAfter, &st.Links[i].Passed)
	}
	st.noneIsNil()
	if ended {
		st.NewAccessRev()
		st.InventorySeq++
	}
	return ended
}

// PruneMachines drops the grants of a service that is gone.
func (st *State) PruneMachines() {
	st.MachineGrants = slices.DeleteFunc(st.MachineGrants, func(g MachineGrant) bool {
		i := st.Find(g.Resource)
		return i < 0 || st.Resources[i].Service == nil
	})
	st.noneIsNil()
}

func (st *State) noneIsNil() {
	if len(st.MachineGrants) == 0 {
		st.MachineGrants = nil
	}
	if len(st.Links) == 0 {
		st.Links = nil
	}
}

func (st *State) holdsMachines() bool {
	return len(st.MachineGrants) > 0 || len(st.Links) > 0 ||
		slices.ContainsFunc(st.Resources, func(r Resource) bool { return r.Service != nil })
}

// tookAway is whether a grant or a link of st is not in next.
func (st *State) tookAway(next *State) bool {
	return slices.ContainsFunc(st.MachineGrants, func(g MachineGrant) bool { return next.FindMachineGrant(g.ID) < 0 }) ||
		slices.ContainsFunc(st.Links, func(l Link) bool { return next.FindLink(l.ID) < 0 })
}

func (st *State) decodeMachines(f file) (bad []string) {
	seen := map[string]bool{}
	for _, g := range f.MachineGrants {
		if !validMachineGrant(g) || seen[g.ID] || len(st.MachineGrants) >= MaxMachineGrants {
			bad = append(bad, g.ID)
			continue
		}
		seen[g.ID] = true
		st.MachineGrants = append(st.MachineGrants, g)
	}
	for _, l := range f.Links {
		if !validLink(l) || seen[l.ID] || len(st.Links) >= MaxLinks {
			bad = append(bad, l.ID)
			continue
		}
		seen[l.ID] = true
		st.Links = append(st.Links, l)
	}
	return bad
}

func (s *Store) MachineGrant(id string) (MachineGrant, bool) {
	st := s.cur.Load()
	if st == nil {
		return MachineGrant{}, false
	}
	if i := st.FindMachineGrant(id); i >= 0 {
		return st.MachineGrants[i], true
	}
	return MachineGrant{}, false
}
