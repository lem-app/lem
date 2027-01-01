// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"crypto/sha256"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	svc    = "svc_01JDX5Q0Z8K3M4N5P6R7S8T9S1"
	svc2   = "svc_01JDX5Q0Z8K3M4N5P6R7S8T9S2"
	grant  = "mgr_01JDX5Q0Z8K3M4N5P6R7S8T9G1"
	grant2 = "mgr_01JDX5Q0Z8K3M4N5P6R7S8T9G2"
)

// mworld is two machines of one owner's: laptop asks for what devbox serves. No round of the control
// plane's runs but those a test runs itself.
type mworld struct {
	t              *testing.T
	h              *cptest.Harness
	owner          *cptest.Browser
	laptop, devbox *mach
}

type mach struct {
	*cptest.Machine
	ctl *cptest.Socket
	seq uint64
}

func machinesSetup(t *testing.T, opts ...func(*cptest.Setup)) *mworld {
	t.Helper()
	h := cptest.New(t, append([]func(*cptest.Setup){cptest.WithFastTiming, withTURN, noLeaseRounds}, opts...)...)
	h.Core.Hub.SpeakMachines()
	w := &mworld{t: t, h: h, owner: h.NewBrowser()}
	w.owner.Login("idp", cptest.Alice.Subject)
	w.devbox = w.machine(w.owner, "192.0.2.10")
	w.laptop = w.machine(w.owner, "192.0.2.11")
	w.list(w.devbox, w.access(grant, svc, w.laptop))
	return w
}

func (w *mworld) machine(b *cptest.Browser, ip string) *mach {
	w.t.Helper()
	m := &mach{Machine: cptest.EnrollMachine(w.t, b, w.h.NewEngine(ip))}
	m.Proto = []int{wire.Version, wire.VersionMachines}
	w.connect(m)
	w.list(m)
	return m
}

func (w *mworld) connect(m *mach) {
	w.t.Helper()
	m.ctl = m.Connect(w.t, w.h)
}

func (w *mworld) access(id, service string, to *mach) wire.MachineGrantItem {
	return accessOf(w.h, id, service, to.Machine)
}

func accessOf(h *cptest.Harness, id, service string, to *cptest.Machine) wire.MachineGrantItem {
	return wire.MachineGrantItem{ID: id, Resource: service, NotAfter: h.Clock.Now().Add(24 * time.Hour).UnixMilli(),
		Grantee: wire.MachineGrantee{Kind: wire.GranteeMachine, LinkedMachine: wire.LinkedMachine{Machine: to.ID,
			KeyVersion: to.KeyVersion, Alg: protocol.KeyAlgEd25519, KeyID: protocol.EncodeBase64URL(token.Random(32))}}}
}

func service(id string) wire.InventoryItem {
	return wire.InventoryItem{Ref: wire.Ref{Kind: "service", ID: id}, Label: "Service", CreatedAt: 1, UpdatedAt: 1,
		Upstream: &wire.Upstream{Kind: "loopback", Port: 5432, Family: "v4"}}
}

func snapshotOf(m *mach, grants []wire.MachineGrantItem, links []wire.LinkItem) *wire.InventorySnapshot {
	m.seq++
	return &wire.InventorySnapshot{Envelope: cptest.Env(), StateID: m.StateID, Seq: m.seq,
		Resources: []wire.InventoryItem{cptest.Terminal(trm), service(svc), service(svc2)}, Grants: []wire.ShareItem{},
		AttachedBy: []wire.Attachment{}, AccessRev: token.RandomID16(), MachineGrants: grants, Links: links}
}

type revocation struct{ permits, grants, shares []string }

// list has the machine report who may reach its services, and returns what it was told to give up before
// its report was answered. It is also a barrier: what it sent before has been handled.
func (w *mworld) list(m *mach, grants ...wire.MachineGrantItem) (r revocation) {
	w.t.Helper()
	m.ctl.Send(snapshotOf(m, grants, nil))
	for {
		switch v := m.ctl.Recv(wait).(type) {
		case *wire.PolicyRevoke:
			r.permits, r.grants, r.shares = append(r.permits, v.PermitIDs...), append(r.grants, v.MachineGrants...), append(r.shares, v.Grants...)
		case *wire.InventoryAck:
			return r
		case nil:
			w.t.Fatal("the machine's report was not answered")
		}
	}
}

func (w *mworld) ask(m *mach, to, service, grant, transport string) string {
	w.t.Helper()
	rid := token.RandomID16()
	m.ctl.Send(&wire.PeerConnect{Envelope: cptest.Env(), RID: rid, Machine: to, Resource: service, Grant: grant,
		CNF: protocol.EncodeBase64URL(token.Random(32)), Transport: transport})
	return rid
}

func (w *mworld) refused(m *mach, rid string) *wire.PeerError {
	w.t.Helper()
	e := cptest.Expect[wire.PeerError](w.t, m.ctl, wait)
	if e.RID != rid {
		w.t.Fatalf("refused %+v, want the answer to %s", e, rid)
	}
	return e
}

func (w *mworld) asked(m *mach, rid string) *wire.PeerConnection {
	w.t.Helper()
	pc := cptest.Expect[wire.PeerConnection](w.t, m.ctl, wait)
	if pc.RID != rid {
		w.t.Fatalf("answered %+v, want the answer to %s", pc, rid)
	}
	return pc
}

// opened is a connection in its handshake; established, it stands.
func (w *mworld) opened() *wire.PeerConnection {
	w.t.Helper()
	pc := w.asked(w.laptop, w.ask(w.laptop, w.devbox.ID, svc, grant, "auto"))
	if rq := cptest.Expect[wire.ConnectionRequest](w.t, w.devbox.ctl, wait); rq.CID != pc.CID {
		w.t.Fatalf("the other machine was asked for %s, want %s", rq.CID, pc.CID)
	}
	return pc
}

func (w *mworld) established() *wire.PeerConnection {
	w.t.Helper()
	pc := w.opened()
	w.devbox.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: pc.CID})
	eventually(w.t, "the connection to stand", func() bool { return w.h.Core.Hub.Established(pc.CID) })
	return pc
}

func (w *mworld) lives(pc *wire.PeerConnection, when string) {
	w.t.Helper()
	if !w.h.Core.Hub.HoldsConn(pc.CID) {
		w.t.Fatalf("%s: the connection ended", when)
	}
}

func (w *mworld) ended(pc *wire.PeerConnection, when string) {
	w.t.Helper()
	eventually(w.t, when+": the connection to end", func() bool { return !w.h.Core.Hub.HoldsConn(pc.CID) })
}

// told reads what the asking machine is told of the connection's end.
func (w *mworld) told(m *mach, pc *wire.PeerConnection, reason string) {
	w.t.Helper()
	if v := cptest.Expect[wire.PeerClosed](w.t, m.ctl, wait); v.CID != pc.CID || v.Reason != reason {
		w.t.Fatalf("told %+v, want the end of %s, %s", v, pc.CID, reason)
	}
}

func (w *mworld) permitRevoked(m *mach, pc *wire.PeerConnection) {
	w.t.Helper()
	id := jti(w.t, pc.Permit)
	for {
		v := cptest.Expect[wire.PolicyRevoke](w.t, m.ctl, wait)
		if slices.Contains(v.PermitIDs, id) {
			return
		}
	}
}

func (w *mworld) exec(q string, args ...any) {
	w.t.Helper()
	if _, err := w.h.Core.DB.SQL().Exec(q, args...); err != nil {
		w.t.Fatal(err)
	}
}

func (w *mworld) count(q string, args ...any) (n int) {
	w.t.Helper()
	if err := w.h.Core.DB.SQL().QueryRow(q, args...).Scan(&n); err != nil {
		w.t.Fatal(err)
	}
	return n
}

func (w *mworld) post(b *cptest.Browser, path string, status int) {
	w.t.Helper()
	if r := b.Do(http.MethodPost, path, nil); r.Status != status {
		w.t.Fatalf("%s: %d %s, want %d", path, r.Status, r.Body, status)
	}
}

func TestAControlPlaneRestartExtendsNoMachinesFromBefore(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	before := w.established()
	w.list(w.devbox, w.access(grant, svc, w.laptop), w.access(grant2, svc2, w.laptop))
	w.devbox.ctl.Close()
	eventually(t, "it to be off", func() bool { return !w.h.Core.Hub.Routable(w.devbox.ID) })
	w.post(w.owner, takeAway(w.devbox, grant2), http.StatusNoContent)

	controlPlaneRestarts(t, w.h)
	w.h.Core.Hub.SpeakMachines()
	w.connect(w.laptop)
	w.list(w.laptop)
	w.connect(w.devbox)
	if r := cptest.Expect[wire.PolicyRevoke](t, w.devbox.ctl, wait); !slices.Equal(r.MachineGrants, []string{grant2}) {
		t.Fatalf("what was taken away before the restart: told %+v", r)
	}
	w.list(w.devbox, w.access(grant, svc, w.laptop))
	w.laptop.ctl.Send(&wire.PeerRestart{Envelope: cptest.Env(), CID: before.CID})
	if e := cptest.Expect[wire.PeerError](t, w.laptop.ctl, wait); e.CID != before.CID || e.Code != "rejected" {
		t.Fatalf("a connection from before the restart: %+v", e)
	}
	after := w.established()
	w.h.Core.Hub.ExtendLeases()
	if le := cptest.Expect[wire.LeaseExtend](t, w.devbox.ctl, wait); le.CID != after.CID {
		t.Fatalf("extended %s, want %s alone", le.CID, after.CID)
	}
}

func takeAway(m *mach, grant string) string {
	return "/v1/machines/" + m.ID + "/grants/" + grant + "/revoke"
}

func copySeen(m *mach) string { return "/v1/machines/" + m.ID + "/copy-seen" }

func relayed(ice []wire.ICEServer) bool {
	return slices.ContainsFunc(ice, func(s wire.ICEServer) bool { return s.Credential != "" })
}

// No release may take or offer the version: both ends list it in one change, once each is whole.
func TestNoSettingOffersTheVersionOfMachines(t *testing.T) {
	parallel(t)
	h := cptest.New(t, cptest.WithFastTiming, withTURN, withOwnTabs, cptest.WithAppSharing)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, b, h.NewEngine("192.0.2.10"))
	m.Proto = []int{wire.Version, wire.VersionLock, wire.VersionMachines}
	m.Connect(t, h)
	if m.Negotiated != wire.VersionLock {
		t.Fatalf("a machine that offers %d was met at %d", wire.VersionMachines, m.Negotiated)
	}
	if slices.Contains(live.SupportedProto, wire.VersionMachines) {
		t.Fatal("the control plane lists the version of machines")
	}
	files, err := filepath.Glob("*.go")
	if err != nil || len(files) == 0 {
		t.Fatal(files, err)
	}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasSuffix(f, "_test.go") && bytes.Contains(b, []byte("speaks.Store(")) {
			t.Errorf("%s changes the versions the control plane takes: only a test may", f)
		}
	}
}

func TestAMachineReachesAServiceOfAnother(t *testing.T) {
	for name, opts := range map[string][]func(*cptest.Setup){"sharing off": nil, "sharing on": {cptest.WithAppSharing}} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			w := machinesSetup(t, opts...)
			if r := w.list(w.devbox, w.access(grant, svc, w.laptop)); len(r.shares)+len(r.grants) != 0 {
				t.Fatalf("the machine was told to give up %+v", r)
			}
			cnf := protocol.EncodeBase64URL(token.Random(32))
			rid := token.RandomID16()
			w.laptop.ctl.Send(&wire.PeerConnect{Envelope: cptest.Env(), RID: rid, Machine: w.devbox.ID, Resource: svc, Grant: grant,
				CNF: cnf, Transport: "auto"})
			pc := w.asked(w.laptop, rid)
			rq := cptest.Expect[wire.ConnectionRequest](t, w.devbox.ctl, wait)
			if rq.CID != pc.CID || rq.Permit != pc.Permit || rq.Transport != "auto" {
				t.Fatalf("the other machine was asked %+v", rq)
			}
			_, _, owner := w.owner.Me()
			c := claims(t, pc.Permit)
			for k, want := range map[string]any{"pv": 3.0, "act": "service.connect", "res": svc, "grt": grant, "rqm": w.laptop.ID,
				"rqv": 1.0, "sub": owner, "aud": protocol.AudiencePrefix + w.devbox.ID, "cid": pc.CID, "sid": nil,
				"cnf": map[string]any{"x5t#S256": cnf}} {
				if !reflect.DeepEqual(c[k], want) {
					t.Errorf("the permit has %s %v, want %v", k, c[k], want)
				}
			}
			key := protocol.EncodeBase64URL(w.devbox.A.Pub)
			if pc.HostKey != (wire.PeerHostKey{Alg: protocol.KeyAlgEd25519, Key: key, KeyVersion: 1}) {
				t.Errorf("the other machine's key is %+v", pc.HostKey)
			}
			if !relayed(pc.ICEServers) || relayed(rq.ICEServers) {
				t.Errorf("relay credentials: asking %v, asked %v; only the one that asks holds a place there", relayed(pc.ICEServers), relayed(rq.ICEServers))
			}

			w.devbox.ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: pc.CID, SDP: "v=0 offer", HP: protocol.EncodeBase64URL(make([]byte, 64))})
			if o := cptest.Expect[wire.PeerOffer](t, w.laptop.ctl, wait); o.CID != pc.CID || o.SDP != "v=0 offer" {
				t.Fatalf("offer %+v", o)
			}
			proof := &wire.PeerSignature{Alg: protocol.KeyAlgEd25519, Key: protocol.EncodeBase64URL(w.laptop.A.Pub), Sig: protocol.EncodeBase64URL(make([]byte, 64))}
			w.laptop.ctl.Send(&wire.PeerAnswer{Envelope: cptest.Env(), CID: pc.CID, SDP: "v=0 answer", Peer: proof})
			if a := cptest.Expect[wire.ConnectionAnswer](t, w.devbox.ctl, wait); a.CID != pc.CID || a.SDP != "v=0 answer" || a.Peer == nil || *a.Peer != *proof {
				t.Fatalf("answer %+v", a)
			}
			w.laptop.ctl.Send(&wire.PeerICE{Envelope: cptest.Env(), CID: pc.CID, Candidate: candidate})
			if i := cptest.Expect[wire.ConnectionICE](t, w.devbox.ctl, wait); i.CID != pc.CID || i.Candidate != candidate {
				t.Fatalf("candidate %+v", i)
			}
			w.devbox.ctl.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: pc.CID, Candidate: candidate})
			if i := cptest.Expect[wire.PeerICE](t, w.laptop.ctl, wait); i.CID != pc.CID || i.Candidate != candidate {
				t.Fatalf("candidate %+v", i)
			}
			w.devbox.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: pc.CID})
			w.laptop.ctl.Send(&wire.PeerEstablished{Envelope: cptest.Env(), CID: pc.CID})
			eventually(t, "the connection to stand", func() bool { return w.h.Core.Hub.Established(pc.CID) })

			w.laptop.ctl.Send(&wire.PeerRestart{Envelope: cptest.Env(), CID: pc.CID})
			if r := cptest.Expect[wire.PeerRestart](t, w.laptop.ctl, wait); r.CID != pc.CID || !relayed(r.ICEServers) {
				t.Fatalf("restart %+v", r)
			}
			if r := cptest.Expect[wire.ConnectionRestart](t, w.devbox.ctl, wait); r.CID != pc.CID || relayed(r.ICEServers) {
				t.Fatalf("restart at the other machine %+v", r)
			}
			if own, shared, machines := w.h.Core.Hub.MintsOf(owner, turn.Own), w.h.Core.Hub.MintsOf(owner, turn.Shared), w.h.Core.Hub.MintsAt(w.laptop.ID, turn.Machines); own != 0 || shared != 0 || machines != 1 {
				t.Errorf("relay credentials counted: own %d, shared %d, the asking machine's %d; want 0, 0 and 1", own, shared, machines)
			}
			if n := w.h.Core.Hub.MintsAt(w.devbox.ID, turn.Machines); n != 0 {
				t.Errorf("%d relay credentials counted at the machine that was asked", n)
			}

			w.devbox.ctl.Send(&wire.ConnectionClosed{Envelope: cptest.Env(), CID: pc.CID, Reason: "peer"})
			w.told(w.laptop, pc, "peer")
			second := w.established()
			w.laptop.ctl.Send(&wire.PeerClosed{Envelope: cptest.Env(), CID: second.CID, Reason: "peer"})
			w.permitRevoked(w.devbox, second)
			w.ended(second, "closed by the one that asked")
		})
	}
}

const candidate = "candidate:1 1 udp 2130706431 192.0.2.1 50000 typ host"

func TestWhatIsRefusedAMachineThatAsks(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	other := w.machine(w.owner, "192.0.2.12")
	stranger := w.h.NewBrowser()
	stranger.Login("idp", cptest.Bob.Subject)
	theirs := w.machine(stranger, "192.0.2.13")
	w.list(theirs, w.access(grant, svc, w.laptop))
	ended, rekeyed := w.access(grant2, svc, w.laptop), w.access(grant2, svc, w.laptop)
	ended.NotAfter = w.h.Clock.Now().UnixMilli()
	rekeyed.Grantee.KeyVersion = 2
	good := w.access(grant, svc, w.laptop)
	for _, c := range []struct {
		name               string
		list               []wire.MachineGrantItem
		to, service, grant string
	}{
		{"a machine there is not", nil, "m_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ", svc, grant},
		{"itself", nil, w.laptop.ID, svc, grant},
		{"another account's machine, which lists it", nil, theirs.ID, svc, grant},
		{"access nobody gave", nil, w.devbox.ID, svc, grant2},
		{"access that ended", []wire.MachineGrantItem{good, ended}, w.devbox.ID, svc, grant2},
		{"access of another machine", []wire.MachineGrantItem{good, w.access(grant2, svc, other)}, w.devbox.ID, svc, grant2},
		{"access under another version of its key", []wire.MachineGrantItem{good, rekeyed}, w.devbox.ID, svc, grant2},
		{"access to another service", []wire.MachineGrantItem{good, w.access(grant2, svc2, w.laptop)}, w.devbox.ID, svc, grant2},
	} {
		if c.list != nil {
			w.list(w.devbox, c.list...)
		}
		if e := w.refused(w.laptop, w.ask(w.laptop, c.to, c.service, c.grant, "auto")); e.Code != "not_found" {
			t.Errorf("%s: %q, want not_found", c.name, e.Code)
		}
	}
	w.devbox.ctl.Quiet(100 * time.Millisecond)
	theirs.ctl.Quiet(100 * time.Millisecond)
	if n := w.h.Core.Hub.MintsAt(w.laptop.ID, turn.Machines); n != 0 {
		t.Errorf("%d relay credentials were made for what was refused", n)
	}

	owner := w.owner.Principal().User.ID
	w.exec("UPDATE users SET status = 'disabled' WHERE id = ?", owner)
	if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc, grant, "auto")); e.Code != "not_found" {
		t.Errorf("its owner disabled: %q, want not_found", e.Code)
	}
	w.exec("UPDATE users SET status = 'active' WHERE id = ?", owner)
	w.list(w.devbox, good)
	w.opened()
}

// The one thing it may learn of the other machine is that it cannot be asked.
func TestAMachineThatCannotBeAskedIsUnavailable(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	unavailable := func(when string) {
		t.Helper()
		if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc, grant, "auto")); e.Code != "unavailable" {
			t.Fatalf("%s: %q, want unavailable", when, e.Code)
		}
	}
	w.devbox.ctl.Close()
	eventually(t, "it to be off", func() bool { return !w.h.Core.Hub.Routable(w.devbox.ID) })
	unavailable("off")
	w.connect(w.devbox)
	w.devbox.ctl.Send(&wire.Heartbeat{Envelope: cptest.Env()})
	eventually(t, "it to be back", func() bool { return w.h.Core.Hub.Routable(w.devbox.ID) })
	unavailable("back, and it has not said who may reach it")
	w.list(w.devbox, w.access(grant, svc, w.laptop))
	pc := w.opened()
	w.devbox.Proto = []int{wire.Version, wire.VersionLock}
	w.connect(w.devbox)
	w.devbox.ctl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.devbox.StateID, Seq: w.devbox.seq + 1,
		Resources: []wire.InventoryItem{cptest.Terminal(trm)}, Grants: []wire.ShareItem{}, AttachedBy: []wire.Attachment{}})
	w.told(w.laptop, pc, "revoked")
	unavailable("on an engine from before")
}

func TestAMachineAsksAsOftenAsABrowser(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	grants := []string{grant, grant2}
	for _, c := range "3456" {
		grants = append(grants, "mgr_01JDX5Q0Z8K3M4N5P6R7S8T9G"+string(c))
	}
	ask := func(g string) *wire.PeerError {
		return w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc2, g, "auto"))
	}
	for range live.ConnectsPerResource {
		if e := ask(grant); e.Code != "not_found" {
			t.Fatalf("within the limit: %+v", e)
		}
	}
	if e := ask(grant); e.Code != "limited" || e.Wait < 200 || e.Wait > 300 {
		t.Fatalf("one more for the same access: %+v, want to wait most of five minutes", e)
	}
	for _, g := range grants[1:5] {
		for range live.ConnectsPerResource {
			if e := ask(g); e.Code != "not_found" {
				t.Fatalf("other access within the limit: %+v", e)
			}
		}
	}
	if e := ask(grants[5]); e.Code != "limited" || e.Wait > 60 {
		t.Fatalf("past the machine's own limit: %+v, want to wait at most a minute", e)
	}
	for _, m := range []*mach{w.laptop, w.devbox} {
		if r := w.owner.Connections(m.ID, trm, "auto"); r.Status != http.StatusCreated {
			t.Fatalf("the owner's own terminal: %d %s", r.Status, r.Body)
		}
	}
}

func TestAMachineBroughtBackFromACopyAsksNothing(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	w.list(w.laptop, w.access(grant2, svc, w.devbox))
	stale := w.laptop.ContinuityToken
	w.connect(w.laptop)
	w.list(w.laptop, w.access(grant2, svc, w.devbox))
	pc := w.established()

	fresh := w.laptop.ContinuityToken
	w.laptop.ContinuityToken = stale
	w.connect(w.laptop)
	w.list(w.laptop, w.access(grant2, svc, w.devbox))
	if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc, grant, "auto")); e.Code != "held" {
		t.Fatalf("held: %q", e.Code)
	}
	w.h.Core.Hub.ExtendLeases()
	w.ended(pc, "held")
	w.permitRevoked(w.devbox, pc)

	if r := w.owner.Connections(w.laptop.ID, trm, "auto"); r.Status != http.StatusCreated {
		t.Fatalf("a terminal on it: %d %s", r.Status, r.Body)
	}
	w.asked(w.devbox, w.ask(w.devbox, w.laptop.ID, svc, grant2, "auto"))

	heldNow := func() bool {
		r := w.owner.Do(http.MethodGet, "/v1/machines?held=1", nil)
		for _, m := range cptest.Body[wire.MachineListResponse](t, r, "machine.list.response").Machines {
			if m.MachineID == w.laptop.ID {
				return m.Held
			}
		}
		t.Fatal("the machine is not listed")
		return false
	}
	if !heldNow() {
		t.Fatal("its owner is not shown that it is held")
	}
	if r := w.owner.Do(http.MethodGet, "/v1/machines", nil); strings.Contains(string(r.Body), "held") {
		t.Fatalf("a page that did not ask was told: %s", r.Body)
	}
	stranger := w.h.NewBrowser()
	stranger.Login("idp", cptest.Bob.Subject)
	w.post(stranger, copySeen(w.laptop), http.StatusNotFound)
	if !heldNow() {
		t.Fatal("a stranger lifted the hold")
	}
	w.h.Clock.Advance(auth.StepUpMaxAge + time.Second)
	if r := w.owner.Do(http.MethodPost, copySeen(w.laptop), nil); r.Status != http.StatusUnauthorized || r.Error() != "reauth_required" || !heldNow() {
		t.Fatalf("without a recent sign-in: %d %s, held %v", r.Status, r.Body, heldNow())
	}
	w.owner.StepUp(cptest.Alice.Subject)
	w.post(w.owner, copySeen(w.laptop), http.StatusNoContent)
	w.post(w.owner, copySeen(w.laptop), http.StatusNoContent)
	if n := w.count("SELECT count(*) FROM audit_events WHERE type = 'machine.copy_seen'"); n != 1 || heldNow() {
		t.Fatalf("seen: %d records, held %v", n, heldNow())
	}
	w.laptop.ctl.Drain()
	w.opened()

	w.laptop.ContinuityToken = fresh
	w.connect(w.laptop)
	w.list(w.laptop)
	if !heldNow() {
		t.Fatal("the next copy is not held")
	}
}

// Without the record nothing would hold the machine, and the mismatch is seen once.
func TestAMachineIsNotSignedInWithoutTheRecordOfItsCopy(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	stale := w.laptop.ContinuityToken
	w.connect(w.laptop)
	w.exec(`CREATE TRIGGER no_alert BEFORE INSERT ON audit_events WHEN NEW.type = 'machine.clone_or_rollback'
		BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`)
	w.laptop.ContinuityToken = stale
	s := w.h.DialControl(w.laptop.A.IP, true)
	s.Send(w.laptop.AuthResponse(t, cptest.Expect[wire.AuthChallenge](t, s, wait), w.laptop.A.Priv))
	if code := s.CloseCode(wait); code != wire.CloseAuthFailed {
		t.Fatalf("signed in with no record: closed with %d, want %d", code, wire.CloseAuthFailed)
	}
	w.exec("DROP TRIGGER no_alert")
	w.connect(w.laptop)
	w.list(w.laptop)
	if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc, grant, "auto")); e.Code != "held" {
		t.Fatalf("the next sign-in: %q, want held", e.Code)
	}
}

func TestAConnectionOutlivesEitherMachinesSession(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	pc := w.established()
	extended := func(when string) {
		t.Helper()
		if le := cptest.Expect[wire.LeaseExtend](t, w.devbox.ctl, wait); le.CID != pc.CID {
			t.Fatalf("%s: extended %s, want %s", when, le.CID, pc.CID)
		}
	}
	w.laptop.ctl.Close()
	eventually(t, "the asking machine to be off", func() bool { return !w.h.Core.Hub.Routable(w.laptop.ID) })
	before := w.h.Core.Hub.Extended(pc.CID)
	w.h.Core.Hub.ExtendLeases()
	w.lives(pc, "the asking machine is away")
	if !w.h.Core.Hub.Extended(pc.CID).Equal(before) {
		t.Fatal("extended for a machine that is not there")
	}
	w.connect(w.laptop)
	extended("the asking machine is back")

	w.devbox.ctl.Close()
	eventually(t, "the other machine to be off", func() bool { return !w.h.Core.Hub.Routable(w.devbox.ID) })
	w.h.Core.Hub.ExtendLeases()
	w.lives(pc, "the other machine is away")
	w.connect(w.devbox)
	extended("the other machine is back, and has not said yet who may reach it")
	w.list(w.devbox, w.access(grant, svc, w.laptop))
	w.lives(pc, "it lists the access")
	if r := w.list(w.devbox); !slices.Contains(r.permits, jti(t, pc.Permit)) {
		t.Fatalf("its list no longer has the access, and it was told %+v", r)
	}
	w.told(w.laptop, pc, "revoked")
	w.ended(pc, "no longer listed")
}

// Nobody extends it any more, and the lease is all it has left.
func TestAConnectionEndsWithItsLeaseWhereAMachineStaysAway(t *testing.T) {
	short := func(s *cptest.Setup) {
		tm := *s.Server.Timing
		tm.LeaseExtend, tm.Lease = 100*time.Millisecond, 600*time.Millisecond
		s.Server.Timing = &tm
	}
	for name, away := range map[string]func(*mworld) *mach{
		"the one that asked": func(w *mworld) *mach { return w.laptop },
		"the one it asked":   func(w *mworld) *mach { return w.devbox },
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			w := machinesSetup(t, short)
			pc := w.established()
			first := w.h.Core.Hub.Extended(pc.CID)
			eventually(t, "a lease to pass", func() bool { return w.h.Core.Hub.Extended(pc.CID).Sub(first) > 600*time.Millisecond })
			w.lives(pc, "both are there, past a lease")
			away(w).ctl.Close()
			w.ended(pc, "away")
		})
	}
}

func TestAHandshakeEndsWithEitherMachinesSession(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	pc := w.opened()
	w.laptop.ctl.Close()
	w.permitRevoked(w.devbox, pc)
	w.ended(pc, "the asking machine went")
	w.connect(w.laptop)
	w.list(w.laptop)

	pc = w.opened()
	w.devbox.ctl.Close()
	if e := cptest.Expect[wire.PeerError](t, w.laptop.ctl, wait); e.CID != pc.CID || e.Code != "rejected" {
		t.Fatalf("told %+v", e)
	}
	w.ended(pc, "the other machine went")
	w.connect(w.devbox)
	// It may have made the connection since. The asking machine is told first, so it can be back, and its
	// report answered, before this is sent.
	w.permitRevoked(w.devbox, pc)
	w.list(w.devbox, w.access(grant, svc, w.laptop))
	w.opened()
}

func TestOnlyTheMachineThatAskedActsOnItsConnection(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	third := w.machine(w.owner, "192.0.2.12")
	sig := w.owner.Signal()
	pc := w.opened()
	acts := func() []any {
		return []any{
			&wire.PeerAnswer{Envelope: cptest.Env(), CID: pc.CID, SDP: "v=0 answer"},
			&wire.PeerICE{Envelope: cptest.Env(), CID: pc.CID, Candidate: candidate},
			&wire.PeerClosed{Envelope: cptest.Env(), CID: pc.CID, Reason: "peer"},
		}
	}
	for _, m := range []*mach{third, w.devbox} {
		for _, a := range acts() {
			m.ctl.Send(a)
		}
	}
	for _, a := range []any{
		&wire.ConnectionOpen{Envelope: cptest.Env(), CID: pc.CID},
		cptest.Answer(pc.CID),
		&wire.ConnectionICE{Envelope: cptest.Env(), CID: pc.CID, Candidate: candidate},
		&wire.BrowserConnectionRestart{Envelope: cptest.Env(), CID: pc.CID},
	} {
		sig.Send(a)
	}
	for range 2 {
		cptest.Expect[wire.BrowserConnectionError](t, sig, wait)
	}
	w.list(third)
	if r := w.list(w.devbox, w.access(grant, svc, w.laptop)); len(r.permits) != 0 {
		t.Fatalf("the machine was told %+v", r)
	}
	w.devbox.ctl.Quiet(200 * time.Millisecond)
	w.lives(pc, "others acted on it")

	w.devbox.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: pc.CID})
	eventually(t, "the connection to stand", func() bool { return w.h.Core.Hub.Established(pc.CID) })
	third.ctl.Send(&wire.PeerRestart{Envelope: cptest.Env(), CID: pc.CID})
	if e := cptest.Expect[wire.PeerError](t, third.ctl, wait); e.CID != pc.CID || e.Code != "rejected" {
		t.Fatalf("a restart by another machine: %+v", e)
	}
	askRestart(sig, pc.CID)
	cptest.Expect[wire.BrowserConnectionError](t, sig, wait)
	w.devbox.ctl.Quiet(200 * time.Millisecond)
	w.laptop.ctl.Quiet(0)
}

func TestAccessIsTakenFromAMachine(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	w.list(w.devbox, w.access(grant, svc, w.laptop), w.access(grant2, svc2, w.laptop))
	pc := w.established()
	other := w.asked(w.laptop, w.ask(w.laptop, w.devbox.ID, svc2, grant2, "auto"))
	cptest.Expect[wire.ConnectionRequest](t, w.devbox.ctl, wait)
	stranger := w.h.NewBrowser()
	stranger.Login("idp", cptest.Bob.Subject)
	w.post(stranger, takeAway(w.devbox, grant), http.StatusNotFound)
	w.post(w.owner, takeAway(w.laptop, grant), http.StatusNotFound)
	w.lives(pc, "taken away by another, and at another machine")

	w.post(w.owner, takeAway(w.devbox, grant), http.StatusNoContent)
	if w.h.Core.Hub.HoldsConn(pc.CID) {
		t.Fatal("taken away, and its connection is still there")
	}
	if r := cptest.Expect[wire.PolicyRevoke](t, w.devbox.ctl, wait); !slices.Equal(r.MachineGrants, []string{grant}) {
		t.Fatalf("the machine was told %+v", r)
	}
	w.permitRevoked(w.devbox, pc)
	w.told(w.laptop, pc, "revoked")
	w.lives(other, "other access was taken away")
	if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc, grant, "auto")); e.Code != "not_found" {
		t.Fatalf("asked again: %q", e.Code)
	}
	w.post(w.owner, takeAway(w.devbox, grant), http.StatusNoContent)
	if n := w.count("SELECT count(*) FROM audit_events WHERE type = 'machine.access_revoked'"); n != 1 {
		t.Fatalf("%d records of one act", n)
	}

	// Its report crossed the revocation, or it did not take it.
	still := w.access(grant, svc, w.laptop)
	if r := w.list(w.devbox, still, w.access(grant2, svc2, w.laptop)); !slices.Contains(r.grants, grant) {
		t.Fatalf("it lists the access still, and was told %+v", r)
	}
	if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc, grant, "auto")); e.Code != "not_found" {
		t.Fatalf("listed still: %q", e.Code)
	}
	w.list(w.devbox)
	if n := w.count("SELECT count(*) FROM machine_grants WHERE machine_id = ?", w.devbox.ID); n != 0 {
		t.Fatalf("%d rows are kept of access that is gone", n)
	}
}

// Whether or not the deployment shares: what was taken away while the machine was off reaches it before
// anything can be asked of it.
func TestAccessTakenAwayWhileTheMachineIsOff(t *testing.T) {
	for name, opts := range map[string][]func(*cptest.Setup){"sharing off": nil, "sharing on": {cptest.WithAppSharing}} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			w := machinesSetup(t, opts...)
			w.devbox.ctl.Close()
			eventually(t, "it to be off", func() bool { return !w.h.Core.Hub.Routable(w.devbox.ID) })
			w.post(w.owner, takeAway(w.devbox, grant), http.StatusNoContent)

			routable := make(chan bool, 1)
			w.h.Core.Hub.BeforeAttach(func() { routable <- w.h.Core.Hub.Routable(w.devbox.ID) })
			w.connect(w.devbox)
			if <-routable {
				t.Fatal("the machine could be asked before it was told")
			}
			w.h.Core.Hub.BeforeAttach(func() {})
			if r := cptest.Expect[wire.PolicyRevoke](t, w.devbox.ctl, wait); !slices.Equal(r.MachineGrants, []string{grant}) {
				t.Fatalf("first it was told %+v", r)
			}
			if r := w.list(w.devbox, w.access(grant, svc, w.laptop)); !slices.Contains(r.grants, grant) {
				t.Fatalf("it lists the access still, and was told %+v", r)
			}
			if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc, grant, "auto")); e.Code != "not_found" {
				t.Fatalf("asked: %q", e.Code)
			}
		})
	}
}

func TestARemovedMachineLosesItsAccessElsewhere(t *testing.T) {
	for name, remove := range map[string]func(*mworld){
		"by its owner": func(w *mworld) { w.post(w.owner, revokePath(w.laptop.ID), http.StatusNoContent) },
		"by itself": func(w *mworld) {
			body := leaveBody(w.t, w.laptop.A.Priv, w.laptop.ID, w.laptop.KeyVersion, leaveChallenge(w.t, w.laptop.A, w.laptop.ID))
			if r := w.laptop.A.Post(leavePath(w.laptop.ID), body); r.Status != http.StatusNoContent {
				w.t.Fatalf("leave: %d %s", r.Status, r.Body)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			w := machinesSetup(t)
			off := w.machine(w.owner, "192.0.2.12")
			w.list(off, w.access(grant2, svc, w.laptop))
			off.ctl.Close()
			eventually(t, "the third to be off", func() bool { return !w.h.Core.Hub.Routable(off.ID) })
			pc := w.established()

			remove(w)
			w.permitRevoked(w.devbox, pc)
			if r := cptest.Expect[wire.PolicyRevoke](t, w.devbox.ctl, wait); !slices.Equal(r.MachineGrants, []string{grant}) {
				t.Fatalf("the machine that is on was told %+v", r)
			}
			w.ended(pc, "removed")
			w.connect(off)
			if r := cptest.Expect[wire.PolicyRevoke](t, off.ctl, wait); !slices.Equal(r.MachineGrants, []string{grant2}) {
				t.Fatalf("the machine that was off was told %+v", r)
			}
		})
	}
}

func TestAMachineThatCannotBeReadKeepsNoConnectionItAskedFor(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	pc := w.established()
	w.exec("ALTER TABLE machines RENAME TO machines_away")
	w.h.Core.Hub.MachineChanged(t.Context(), w.laptop.ID)
	w.permitRevoked(w.devbox, pc)
	w.ended(pc, "its machine could not be read")
	if code := w.laptop.ctl.CloseCode(wait); code != wire.CloseReauth {
		t.Fatalf("closed with %d, want %d", code, wire.CloseReauth)
	}
}

// What ends a connection while it is being made has looked for it before there was one.
func TestAConnectionIsNotMadeOfWhatEndedMeanwhile(t *testing.T) {
	for name, ends := range map[string]func(*mworld){
		"the access is taken away":   func(w *mworld) { w.post(w.owner, takeAway(w.devbox, grant), http.StatusNoContent) },
		"the asking machine is gone": func(w *mworld) { w.post(w.owner, revokePath(w.laptop.ID), http.StatusNoContent) },
		"the other machine is gone":  func(w *mworld) { w.post(w.owner, revokePath(w.devbox.ID), http.StatusNoContent) },
		"the asking machine has another session": func(w *mworld) {
			w.connect(w.laptop)
			w.list(w.laptop)
		},
		"the owner is disabled":         func(w *mworld) { w.exec("UPDATE users SET status = 'disabled'") },
		"the asking machine's key goes": func(w *mworld) { w.exec("UPDATE machines SET key_version = 2 WHERE id = ?", w.laptop.ID) },
		"the other machine's key goes":  func(w *mworld) { w.exec("UPDATE machines SET key_version = 2 WHERE id = ?", w.devbox.ID) },
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			w := machinesSetup(t)
			w.h.Core.Hub.MachineMinted(func() { ends(w) })
			asker := w.laptop.ctl
			rid := w.ask(w.laptop, w.devbox.ID, svc, grant, "auto")
			for v := asker.Recv(wait); v != nil; v = asker.Recv(wait) {
				if e, ok := v.(*wire.PeerError); ok && e.RID == rid {
					break
				}
			}
			for v := w.devbox.ctl.Recv(100 * time.Millisecond); v != nil; v = w.devbox.ctl.Recv(100 * time.Millisecond) {
				if _, ok := v.(*wire.ConnectionRequest); ok {
					t.Fatal("the other machine was asked all the same")
				}
			}
			eventually(t, "no connection to be held", func() bool { return w.h.Core.Hub.Conns() == 0 })
		})
	}
}

// Nothing in the product replaces a key today, so the row is written.
func TestAMachinesConnectionEndsWithEitherKey(t *testing.T) {
	for name, of := range map[string]func(*mworld) *mach{
		"the one that asked": func(w *mworld) *mach { return w.laptop },
		"the one it asked":   func(w *mworld) *mach { return w.devbox },
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			w := machinesSetup(t)
			pc := w.established()
			w.h.Core.Hub.ExtendLeases()
			w.lives(pc, "a lease round")
			w.exec("UPDATE machines SET key_version = 2 WHERE id = ?", of(w).ID)
			w.h.Core.Hub.ExtendLeases()
			w.permitRevoked(w.devbox, pc)
			w.ended(pc, "its key was replaced")
		})
	}
}

// A page loaded before there was any of it refuses the whole list over a kind or a member it does not know.
func TestWhatIsBetweenMachinesIsListedForAPageThatAsks(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	fp := sha256.Sum256([]byte("devbox"))
	link := wire.LinkItem{ID: grant2, Host: wire.LinkedMachine{Machine: w.laptop.ID, KeyVersion: 1, Alg: protocol.KeyAlgEd25519,
		KeyID: protocol.EncodeBase64URL(fp[:])}, Resource: svc2, NotAfter: w.h.Clock.Now().Add(time.Hour).UnixMilli()}
	item := w.access(grant, svc, w.laptop)
	link.State = "connected"
	snap := snapshotOf(w.devbox, []wire.MachineGrantItem{item}, []wire.LinkItem{link})
	snap.AttachedBy = []wire.Attachment{{Resource: trm, Sub: "u_1", Mode: "control"}, {Resource: svc, Sub: "u_1", Machine: w.laptop.ID, Mode: wire.ModeUse}}
	w.devbox.ctl.Send(snap)
	cptest.Expect[wire.InventoryAck](t, w.devbox.ctl, wait)

	list := func(query string) (wire.ResourceListResponse, string) {
		t.Helper()
		r := w.owner.Do(http.MethodGet, "/v1/machines/"+w.devbox.ID+"/resources"+query, nil)
		return cptest.Body[wire.ResourceListResponse](t, r, "resource.list.response"), string(r.Body)
	}
	before, raw := list("?names=1&terminals=1")
	for _, word := range []string{"service", "svc_", "access_rev", "machine_grants", "links", "mgr_", `"attached":[`} {
		if strings.Contains(raw, word) {
			t.Errorf("a page that did not ask was given %q: %s", word, raw)
		}
	}
	if len(before.Resources) != 1 || before.Resources[0].Ref.ID != trm {
		t.Fatalf("it reads %+v", before.Resources)
	}
	asked, _ := list("?machines=1")
	if len(asked.Resources) != 3 || len(asked.MachineGrants) != 1 || asked.MachineGrants[0] != (wire.ListedMachineGrant{MachineGrantItem: item}) ||
		len(asked.Links) != 1 || asked.Links[0] != link || asked.AccessRev != snap.AccessRev ||
		!slices.Equal(asked.Attached, []wire.MachineAttachment{{Resource: svc, Machine: w.laptop.ID}}) {
		t.Fatalf("a page that asks reads %+v", asked)
	}
	w.devbox.ctl.Close()
	eventually(t, "it to be off", func() bool { return !w.h.Core.Hub.Routable(w.devbox.ID) })
	w.post(w.owner, takeAway(w.devbox, grant), http.StatusNoContent)
	if off, _ := list("?machines=1"); len(off.MachineGrants) != 1 || !off.MachineGrants[0].Ending || len(off.Links) != 1 {
		t.Fatalf("off, with the access taken away: %+v", off)
	}

	w.devbox.Proto = []int{wire.Version, wire.VersionLock}
	w.connect(w.devbox)
	w.devbox.ctl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.devbox.StateID, Seq: w.devbox.seq + 1,
		Resources: []wire.InventoryItem{cptest.Terminal(trm)}, Grants: []wire.ShareItem{}, AttachedBy: []wire.Attachment{}})
	cptest.Expect[wire.InventoryAck](t, w.devbox.ctl, wait)
	if old, _ := list("?machines=1"); old.AccessRev != "" || old.MachineGrants != nil || old.Links != nil || old.Attached != nil {
		t.Fatalf("back on an engine from before: %+v", old)
	}
}

func TestTheMachinesKeysAreListedForAPageThatAsks(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	keys := func(query string) map[string]*wire.MachineKeyID {
		t.Helper()
		out := map[string]*wire.MachineKeyID{}
		for _, m := range cptest.Body[wire.MachineListResponse](t, w.owner.Do(http.MethodGet, "/v1/machines"+query, nil), "machine.list.response").Machines {
			out[m.MachineID] = m.Key
		}
		return out
	}
	if k := keys(""); k[w.laptop.ID] != nil {
		t.Errorf("a page that did not ask was given %+v", k[w.laptop.ID])
	}
	key, err := protocol.ParseMachineKey(protocol.KeyAlgEd25519, w.laptop.A.Pub)
	if err != nil {
		t.Fatal(err)
	}
	id := key.ID()
	want := wire.MachineKeyID{Alg: protocol.KeyAlgEd25519, KeyID: protocol.EncodeBase64URL(id[:])}
	if got := keys("?keys=1")[w.laptop.ID]; got == nil || *got != want {
		t.Errorf("the laptop's key: %+v, want %+v", got, want)
	}
	w.post(w.owner, revokePath(w.laptop.ID), http.StatusNoContent)
	if got := keys("?keys=1")[w.laptop.ID]; got != nil {
		t.Errorf("a removed machine is listed with its key: %+v", got)
	}
}

// A machine's connection has no socket that opened it, and its record is looked for by what ends it at any age.
func TestAMachinesConnectionIsFoundHoweverOldItIs(t *testing.T) {
	for name, ends := range map[string]func(*mworld){
		"its access is taken away":     func(w *mworld) { w.post(w.owner, takeAway(w.devbox, grant), http.StatusNoContent) },
		"its access is listed no more": func(w *mworld) { w.list(w.devbox) },
		"the asking machine is gone":   func(w *mworld) { w.post(w.owner, revokePath(w.laptop.ID), http.StatusNoContent) },
		"the other machine is gone":    func(w *mworld) { w.post(w.owner, revokePath(w.devbox.ID), http.StatusNoContent) },
		"the owner is disabled": func(w *mworld) {
			w.exec("UPDATE users SET status = 'disabled'")
			w.h.Core.Hub.ExtendLeases()
		},
		"a key is replaced": func(w *mworld) {
			w.exec("UPDATE machines SET key_version = 2 WHERE id = ?", w.laptop.ID)
			w.h.Core.Hub.ExtendLeases()
		},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			w := machinesSetup(t)
			pc := w.established()
			w.h.Core.Hub.AgeConns(4 * time.Hour)
			w.h.Core.Hub.Sweep()
			w.lives(pc, "four hours old")
			ends(w)
			w.ended(pc, name)
		})
	}
}

// Whoever knows a machine's ID may list access for it, and must not learn of its removal by that.
func TestAnotherAccountIsNotToldThatAMachineIsGone(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	stranger := w.h.NewBrowser()
	stranger.Login("idp", cptest.Bob.Subject)
	theirs := w.machine(stranger, "192.0.2.13")
	kept, taken := w.access(grant, svc, w.laptop), w.access(grant2, svc, w.laptop)
	w.list(theirs, kept, taken)
	w.post(stranger, takeAway(theirs, grant2), http.StatusNoContent)
	cptest.Expect[wire.PolicyRevoke](t, theirs.ctl, wait)

	w.post(w.owner, revokePath(w.laptop.ID), http.StatusNoContent)
	if r := w.list(theirs, kept); len(r.grants) != 0 {
		t.Fatalf("another account's machine was told to give up %v", r.grants)
	}
	if r := w.list(theirs, kept, w.access(grant2, svc2, w.laptop)); len(r.grants) != 0 {
		t.Fatalf("another account's machine, with a new list, was told to give up %v", r.grants)
	}
}

// Whatever a degraded machine lists, it is asked for nothing, and what waits for it is not forgotten.
func TestADegradedMachineBringsNoAccessBack(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	w.list(w.devbox, w.access(grant, svc, w.laptop), w.access(grant2, svc2, w.laptop))
	w.devbox.ctl.Close()
	eventually(t, "it to be off", func() bool { return !w.h.Core.Hub.Routable(w.devbox.ID) })
	w.post(w.owner, takeAway(w.devbox, grant), http.StatusNoContent)

	w.devbox.Degraded = "state_lost"
	w.connect(w.devbox)
	w.list(w.devbox, w.access(grant, svc, w.laptop), w.access(grant2, svc2, w.laptop))
	for g, service := range map[string]string{grant: svc, grant2: svc2} {
		if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, service, g, "auto")); e.Code != "not_found" {
			t.Fatalf("%s, listed by a degraded machine: %q", g, e.Code)
		}
	}
	w.list(w.devbox)

	w.devbox.Degraded = ""
	w.connect(w.devbox)
	if r := w.list(w.devbox, w.access(grant, svc, w.laptop), w.access(grant2, svc2, w.laptop)); !slices.Contains(r.grants, grant) || slices.Contains(r.grants, grant2) {
		t.Fatalf("whole again, it was told to give up %v", r.grants)
	}
	if e := w.refused(w.laptop, w.ask(w.laptop, w.devbox.ID, svc, grant, "auto")); e.Code != "not_found" {
		t.Fatalf("taken away before: %q", e.Code)
	}
	w.asked(w.laptop, w.ask(w.laptop, w.devbox.ID, svc2, grant2, "auto"))
}

func TestAMachineSendsAnotherNoMoreThanAHandshake(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	pc := w.opened()
	for _, junk := range []string{"candidate:junk", candidate + " ufrag"} {
		w.laptop.ctl.Send(&wire.PeerICE{Envelope: cptest.Env(), CID: pc.CID, Candidate: junk})
	}
	for range live.MaxICEPerCID + 1 {
		w.laptop.ctl.Send(&wire.PeerICE{Envelope: cptest.Env(), CID: pc.CID, Candidate: candidate})
	}
	for range live.MaxSDPPerCID + 1 {
		w.laptop.ctl.Send(&wire.PeerAnswer{Envelope: cptest.Env(), CID: pc.CID, SDP: "v=0 answer"})
	}
	w.list(w.laptop)
	answers, candidates := 0, 0
	for v := w.devbox.ctl.Recv(wait); v != nil; v = w.devbox.ctl.Recv(300 * time.Millisecond) {
		switch m := v.(type) {
		case *wire.ConnectionAnswer:
			answers++
		case *wire.ConnectionICE:
			candidates++
			if m.Candidate != candidate {
				t.Errorf("passed on %q", m.Candidate)
			}
		}
	}
	// What is no candidate counts as one.
	if answers != live.MaxSDPPerCID || candidates != live.MaxICEPerCID-2 {
		t.Errorf("%d answers and %d candidates were passed on, want %d and %d", answers, candidates, live.MaxSDPPerCID, live.MaxICEPerCID-2)
	}
}

// What a machine answers because another asks is not counted against it: past the limit its session closes,
// and with it goes the signalling of its owner's terminals.
func TestAMachineThatAsksCannotCutTheOthersSession(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	pc := w.opened()
	w.devbox.ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: pc.CID, SDP: "v=0 offer", HP: offerHP})
	for range live.MaxICEPerCID {
		w.devbox.ctl.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: pc.CID, Candidate: candidate})
	}
	// Its two snapshots so far, and the one after.
	for range live.MessagesPerMinute - 3 {
		w.devbox.ctl.Send(&wire.Heartbeat{Envelope: cptest.Env(), TS: 1})
	}
	w.list(w.devbox, w.access(grant, svc, w.laptop))
	w.devbox.ctl.Send(&wire.Heartbeat{Envelope: cptest.Env(), TS: 1})
	if code := w.devbox.ctl.CloseCode(wait); code != wire.CloseProtocol {
		t.Fatalf("past its own limit: closed with %d, want %d", code, wire.CloseProtocol)
	}
}

func TestAMachineSpendsNoOthersRequests(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	third := w.machine(w.owner, "192.0.2.12")
	for range live.ConnectsPerResource {
		if e := w.refused(third, w.ask(third, w.devbox.ID, svc, grant, "auto")); e.Code != "not_found" {
			t.Fatalf("another machine's access: %+v", e)
		}
	}
	if e := w.refused(third, w.ask(third, w.devbox.ID, svc, grant, "auto")); e.Code != "limited" {
		t.Fatalf("once more: %+v", e)
	}
	w.opened()
}

func TestAMachineRestartsAsABrowserMay(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	pc := w.opened()
	restart := func() { w.laptop.ctl.Send(&wire.PeerRestart{Envelope: cptest.Env(), CID: pc.CID}) }
	refused := func(when string) {
		t.Helper()
		restart()
		if e := cptest.Expect[wire.PeerError](t, w.laptop.ctl, wait); e.CID != pc.CID || e.Code != "rejected" {
			t.Fatalf("%s: %+v", when, e)
		}
	}
	refused("not established yet")
	w.devbox.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: pc.CID})
	eventually(t, "the connection to stand", func() bool { return w.h.Core.Hub.Established(pc.CID) })
	restart()
	cptest.Expect[wire.PeerRestart](t, w.laptop.ctl, wait)
	refused("one is under way")
	w.laptop.ctl.Send(&wire.PeerAnswer{Envelope: cptest.Env(), CID: pc.CID, SDP: "v=0 answer"})
	cptest.Expect[wire.ConnectionRestart](t, w.devbox.ctl, wait)
	cptest.Expect[wire.ConnectionAnswer](t, w.devbox.ctl, wait)
	w.devbox.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: pc.CID})
	w.list(w.devbox, w.access(grant, svc, w.laptop))
	refused("one was just made")
	w.lives(pc, "restarts refused")
	w.h.Core.Hub.RestartedAgo(pc.CID, live.RestartEvery+time.Second)
	restart()
	cptest.Expect[wire.PeerRestart](t, w.laptop.ctl, wait)
}

func TestTheControlPlaneForgetsAccessTakenAwayLongAgo(t *testing.T) {
	parallel(t)
	w := machinesSetup(t, func(s *cptest.Setup) {
		tm := *s.Server.Timing
		tm.LeaseExtend = 100 * time.Millisecond
		s.Server.Timing = &tm
	})
	w.list(w.devbox, w.access(grant, svc, w.laptop), w.access(grant2, svc2, w.laptop))
	w.devbox.ctl.Close()
	eventually(t, "it to be off", func() bool { return !w.h.Core.Hub.Routable(w.devbox.ID) })
	w.post(w.owner, takeAway(w.devbox, grant), http.StatusNoContent)
	w.exec("UPDATE machine_grants SET revoked_at = ? WHERE grant_id = ?", w.h.Clock.Now().Add(-90*24*time.Hour).Unix(), grant)
	eventually(t, "it to be forgotten", func() bool { return w.count("SELECT count(*) FROM machine_grants") == 1 })
}

func TestAnOldPageIsNotGivenServicesThatWentUnseen(t *testing.T) {
	parallel(t)
	w := machinesSetup(t)
	w.devbox.StateID = token.RandomID16()
	w.devbox.ctl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.devbox.StateID, Seq: 1,
		Resources: []wire.InventoryItem{}, Grants: []wire.ShareItem{}, AttachedBy: []wire.Attachment{}, AccessRev: token.RandomID16()})
	cptest.Expect[wire.InventoryAck](t, w.devbox.ctl, wait)
	unknown := func(query string) (ids []string) {
		t.Helper()
		r := w.owner.Do(http.MethodGet, "/v1/machines/"+w.devbox.ID+"/resources"+query, nil)
		for _, ref := range cptest.Body[wire.ResourceListResponse](t, r, "resource.list.response").Unknown {
			ids = append(ids, ref.ID)
		}
		slices.Sort(ids)
		return ids
	}
	if got := unknown(""); !slices.Equal(got, []string{trm}) {
		t.Errorf("a page that did not ask was given %v", got)
	}
	if got, want := unknown("?machines=1"), []string{svc, svc2, trm}; !slices.Equal(got, want) {
		t.Errorf("a page that asks was given %v, want %v", got, want)
	}
}

func TestAMachineIsToldToWaitFromASecondToFiveMinutes(t *testing.T) {
	for d, want := range map[time.Duration]int{0: 1, time.Millisecond: 1, time.Second + 1: 2, 5 * time.Minute: 300, 10 * time.Minute: 300} {
		if got := live.PeerWait(d); got != want {
			t.Errorf("%v: told to wait %d s, want %d", d, got, want)
		}
	}
}
