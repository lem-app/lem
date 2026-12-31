// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package state

import (
	"bytes"
	"fmt"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

func TestTheAccessBetweenMachinesOnDisk(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Millisecond)
	const service = "svc_01JDX5Q0Z8K3M4N5P6R7S8T9SV"
	id := func(i int) string { return fmt.Sprintf("mgr_01JDX5Q0Z8K3M4N5P6R7S8T9%02d", i) }
	pin := PinnedMachine{Machine: "m_1", KeyVersion: 1, Alg: protocol.KeyAlgEd25519, KeyID: strings.Repeat("A", 43)}
	grant := MachineGrant{ID: id(1), Resource: service, Grantee: MachineGrantee{Kind: GranteeMachine, PinnedMachine: pin}, NotAfter: now.Add(time.Hour), OpID: "op", CreatedAt: now}
	link := Link{ID: id(2), Host: pin, Resource: service, Name: "db", MachineName: "devbox", Listen: &Listen{Port: 15432, Kind: "tcp"}, NotAfter: now.Add(time.Hour), OpID: "op", CreatedAt: now}
	st := Fresh()
	st.Resources = []Resource{{Meta: resource.Meta{Ref: resource.Ref{Kind: resource.KindService, ID: service}, Label: "db", CreatedAt: now, UpdatedAt: now},
		Service: &ServiceRecord{Spec: resource.AppSpec{Upstream: resource.Upstream{Kind: "loopback", Addr: netip.MustParseAddrPort("127.0.0.1:5432")}}}}}
	st.MachineGrants, st.Links = []MachineGrant{grant}, []Link{link}
	encode := func(st *State) []byte {
		t.Helper()
		b, err := st.Marshal()
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	toAll, listed := grant, link
	toAll.ID, toAll.Grantee = id(4), MachineGrantee{Kind: GranteeNetwork}
	listed.ID, listed.Host = id(5), PinnedMachine{Machine: "m_1"}
	network := st.Clone()
	network.MachineGrants, network.Links = append(network.MachineGrants, toAll), append(network.Links, listed)
	if got, bad, err := Decode(encode(network)); err != nil || len(bad) != 0 || got.MachineGrants[1] != toAll || !got.Links[1].Same(listed) {
		t.Fatalf("the network's: %+v %v %v", got, bad, err)
	}
	whole := encode(st)
	got, bad, err := Decode(whole)
	if err != nil || len(bad) != 0 || len(got.Resources) != 1 || got.MachineGrants[0] != grant || !got.Links[0].Same(link) || got.Links[0].ID != link.ID {
		t.Fatalf("%+v %v %v", got, bad, err)
	}
	noted := st.Clone()
	noted.MachineGrants[0].Passed, noted.MachineGrants[0].After = 1, 2
	noted.Links[0].Passed, noted.Links[0].After = 1, 2
	if !bytes.Equal(encode(noted), whole) {
		t.Error("what passed on the machine's own clock is written to the disk")
	}
	for _, schema := range []string{"1", "2", "3"} {
		if _, _, err := Decode(bytes.Replace(whole, []byte(`"schema": 4`), []byte(`"schema": `+schema), 1)); err == nil {
			t.Errorf("read at schema %s", schema)
		}
	}
	alone := st.Clone()
	alone.MachineGrants, alone.Links = nil, nil
	early, bad, err := Decode(bytes.Replace(encode(alone), []byte(`"schema": 4`), []byte(`"schema": 3`), 1))
	if err != nil || len(bad) != 1 || len(early.Resources) != 0 || len(early.Quarantined) != 1 {
		t.Errorf("a service at schema 3: %+v %v %v", early, bad, err)
	}

	// Of a file that something else wrote, what is not whole is dropped and the rest is kept.
	for what, bend := range map[string]func(*MachineGrant){
		"an ID twice":              func(*MachineGrant) {},
		"a share's ID":             func(g *MachineGrant) { g.ID = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9S1" },
		"a terminal":               func(g *MachineGrant) { g.ID, g.Resource = id(3), "trm_01JDX5Q0Z8K3M4N5P6R7S8T9S1" },
		"another kind of grantee":  func(g *MachineGrant) { g.ID, g.Grantee.Kind = id(3), "group" },
		"the network and one":      func(g *MachineGrant) { g.ID, g.Grantee.Kind = id(3), GranteeNetwork },
		"a machine with no key":    func(g *MachineGrant) { g.ID, g.Grantee.PinnedMachine = id(3), PinnedMachine{Machine: "m_1"} },
		"no end":                   func(g *MachineGrant) { g.ID, g.NotAfter = id(3), time.Time{} },
		"a label not implemented":  func(g *MachineGrant) { g.ID, g.Grantee.Alg = id(3), "ML-DSA-65" },
		"a key ID that is not one": func(g *MachineGrant) { g.ID, g.Grantee.KeyID = id(3), "AAAA" },
	} {
		s, g := st.Clone(), grant
		bend(&g)
		s.MachineGrants = append(s.MachineGrants, g)
		if got, bad, err := Decode(encode(s)); err != nil || len(bad) != 1 || len(got.MachineGrants) != 1 || len(got.Links) != 1 {
			t.Errorf("%s: %+v %v %v", what, got, bad, err)
		}
	}
	for what, bend := range map[string]func(*Link){
		"a grant's ID":        func(l *Link) { l.ID = grant.ID },
		"a name with a slash": func(l *Link) { l.ID, l.Name = id(3), "a/b" },
		"no machine":          func(l *Link) { l.ID, l.Host = id(3), PinnedMachine{} },
		"half a key":          func(l *Link) { l.ID, l.Host.KeyID = id(3), "" },
		"a low port":          func(l *Link) { l.ID, l.Listen = id(3), &Listen{Port: 80, Kind: "tcp"} },
	} {
		s, l := st.Clone(), link
		bend(&l)
		s.Links = append(s.Links, l)
		if got, bad, err := Decode(encode(s)); err != nil || len(bad) != 1 || len(got.MachineGrants) != 1 || len(got.Links) != 1 {
			t.Errorf("%s: %+v %v %v", what, got, bad, err)
		}
	}
}
