// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"context"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/server"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type accessConn struct {
	cid, jti string
	ctl, sig *cptest.Socket
	// A machine's own: the machine that asked for it, which has no page.
	asker *cptest.Socket
	told  bool
}

// Every kind of connection there is, on three machines. No round of the control plane's runs but
// those a test runs itself.
type accessWorld struct {
	*sworld
	phone            *cptest.Browser
	otherCtl, bobCtl *cptest.Socket
	view, typing     wire.ShareView
	carols           wire.ShareView
	conns            map[string]*accessConn
	access           []wire.MachineGrantItem
}

const (
	aliceDesk      = "alice's"
	aliceOrphan    = "alice's, its socket gone"
	aliceHandshake = "alice's, in its handshake"
	aliceUnopened  = "alice's, not opened yet"
	aliceTab       = "alice's, in a tab of its own"
	aliceOther     = "alice's, on her other machine"
	alicePhone     = "alice's, on her phone"
	bobView        = "bob's view"
	bobTab         = "bob's view, in a tab of its own"
	bobTyping      = "bob's typing"
	carolView      = "carol's view"
	bobOwn         = "bob's, on his own machine"
	machineIn      = "alice's other machine's, to this one"
	machineOut     = "this machine's, to alice's other one"
)

var (
	atDesk  = []string{aliceDesk, aliceOrphan, aliceHandshake, aliceUnopened, aliceTab, aliceOther}
	alices  = append(slices.Clone(atDesk), alicePhone)
	between = []string{machineIn, machineOut}
	guests  = []string{bobView, bobTab, bobTyping, carolView}
	theView = []string{bobView, bobTab}
	bobs    = []string{bobView, bobTab, bobTyping, bobOwn}
	onAlice = []string{aliceDesk, aliceOrphan, aliceHandshake, aliceUnopened, aliceTab, alicePhone, bobView, bobTab, bobTyping, carolView, machineIn, machineOut}
)

func but(names []string, out ...string) []string {
	return slices.DeleteFunc(slices.Clone(names), func(n string) bool { return slices.Contains(out, n) })
}

func accessSetup(t *testing.T) *accessWorld {
	t.Helper()
	w := &accessWorld{sworld: tabWorld(t, noLeaseRounds), conns: map[string]*accessConn{}}
	w.phone, _ = w.login("idp", cptest.Alice.Subject)
	carol, _ := w.login("idp", cptest.Carol.Subject)
	machine := func(b *cptest.Browser, ip string) (*cptest.Machine, *cptest.Socket) {
		m := cptest.EnrollMachine(t, b, w.h.NewEngine(ip))
		ctl := m.Connect(t, w.h)
		m.Snapshot(t, ctl, 1, cptest.Terminal(trm))
		return m, ctl
	}
	other, otherCtl := machine(w.alice, "192.0.2.11")
	own, bobCtl := machine(w.bob, "192.0.2.12")
	w.otherCtl, w.bobCtl = otherCtl, bobCtl
	w.view = w.give(w.bob, trm, "terminal.viewer")
	w.typing = w.give(w.bob, trm2, "terminal.typist")
	w.carols = w.give(carol, trm, "terminal.viewer")
	w.snap(item(w.view), item(w.typing), item(w.carols))
	w.reachEachOther(other)

	desk, gone, bob := w.alice.Signal(), w.alice.Signal(), w.bob.Signal()
	w.open(aliceDesk, w.ctl, desk, w.alice.Connections(w.m.ID, trm, "auto"), true)
	w.open(aliceOrphan, w.ctl, gone, w.alice.Connections(w.m.ID, trm2, "auto"), true)
	w.orphaned(gone, w.conns[aliceOrphan].cid)
	w.open(aliceHandshake, w.ctl, desk, w.alice.Connections(w.m.ID, trm, "auto"), false)
	unopened := cptest.Body[wire.ConnectionCreateResponse](t, w.alice.Connections(w.m.ID, trm, "auto"), "connection.create.response")
	w.conns[aliceUnopened] = &accessConn{cid: unopened.CID, jti: jti(t, unopened.Permit), ctl: w.ctl}
	w.open(aliceOther, w.otherCtl, desk, w.alice.Connections(other.ID, trm, "auto"), true)
	w.open(alicePhone, w.ctl, w.phone.Signal(), w.phone.Connections(w.m.ID, trm, "auto"), true)
	tab := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	w.open(aliceTab, w.ctl, tab.socket(), tab.connectReq("auto"), true)
	w.open(bobView, w.ctl, bob, w.bob.GuestConnection(w.view.ID, w.m.ID, trm, "auto"), true)
	w.open(bobTyping, w.ctl, bob, w.bob.GuestConnection(w.typing.ID, w.m.ID, trm2, "auto"), true)
	guestTab := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm, w.view.ID, ""))
	w.open(bobTab, w.ctl, guestTab.socket(), guestTab.connectReq("auto"), true)
	w.open(carolView, w.ctl, carol.Signal(), carol.GuestConnection(w.carols.ID, w.m.ID, trm, "auto"), true)
	w.open(bobOwn, bobCtl, bob, w.bob.Connections(own.ID, trm, "auto"), true)
	w.reach(machineIn, w.otherCtl, w.ctl, w.m.ID, grant)
	w.reach(machineOut, w.ctl, w.otherCtl, other.ID, grant2)
	return w
}

// reachEachOther brings alice's two machines to the version of machines, each with access to the other.
func (w *accessWorld) reachEachOther(other *cptest.Machine) {
	w.t.Helper()
	w.h.Core.Hub.SpeakMachines()
	w.m.Proto, other.Proto = []int{wire.Version, wire.VersionMachines}, []int{wire.Version, wire.VersionMachines}
	w.ctl.Close()
	w.otherCtl.Close()
	w.ctl, w.otherCtl = w.m.Connect(w.t, w.h), other.Connect(w.t, w.h)
	w.access = []wire.MachineGrantItem{accessOf(w.h, grant, svc, other)}
	w.reports(item(w.view), item(w.typing), item(w.carols))
	cptest.Expect[wire.InventoryAck](w.t, w.ctl, wait)
	w.otherCtl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: other.StateID, Seq: 2,
		Resources: []wire.InventoryItem{cptest.Terminal(trm), service(svc)}, Grants: []wire.ShareItem{}, AttachedBy: []wire.Attachment{},
		MachineGrants: []wire.MachineGrantItem{accessOf(w.h, grant2, svc, w.m)}})
	cptest.Expect[wire.InventoryAck](w.t, w.otherCtl, wait)
}

func (w *accessWorld) reports(shares ...wire.ShareItem) {
	w.seq++
	w.ctl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.m.StateID, Seq: w.seq,
		Resources: []wire.InventoryItem{cptest.Terminal(trm), cptest.Terminal(trm2), service(svc)},
		Grants:    shares, AttachedBy: []wire.Attachment{}, MachineGrants: w.access})
}

func (w *accessWorld) reach(name string, asker, ctl *cptest.Socket, to, grant string) {
	w.t.Helper()
	asker.Send(&wire.PeerConnect{Envelope: cptest.Env(), RID: token.RandomID16(), Machine: to, Resource: svc, Grant: grant,
		CNF: protocol.EncodeBase64URL(token.Random(32)), Transport: "auto"})
	pc := cptest.Expect[wire.PeerConnection](w.t, asker, wait)
	cptest.Expect[wire.ConnectionRequest](w.t, ctl, wait)
	ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: pc.CID})
	eventually(w.t, name+" to stand", func() bool { return w.h.Core.Hub.Established(pc.CID) })
	w.conns[name] = &accessConn{cid: pc.CID, jti: jti(w.t, pc.Permit), ctl: ctl, asker: asker}
}

func (w *accessWorld) peerTold(v *wire.PeerClosed, ended []string) {
	w.t.Helper()
	i := slices.IndexFunc(ended, func(n string) bool { return w.conns[n].cid == v.CID })
	if i < 0 || v.Reason != "revoked" {
		w.t.Fatalf("a machine was told %+v, with %q ended", v, ended)
	}
	w.conns[ended[i]].told = true
}

func (w *accessWorld) open(name string, ctl, sig *cptest.Socket, r *cptest.Response, established bool) {
	w.t.Helper()
	on := *w.sworld
	on.ctl = ctl
	cr, jti := on.opened(sig, r, established)
	w.conns[name] = &accessConn{cid: cr.CID, jti: jti, ctl: ctl, sig: sig}
}

func (w *accessWorld) held() (names []string) {
	for name, c := range w.conns {
		if w.h.Core.Hub.HoldsConn(c.cid) {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names
}

func (w *accessWorld) left(ended []string) []string {
	return slices.Sorted(slices.Values(but(slices.Collect(maps.Keys(w.conns)), ended...)))
}

// Each machine is told the permits that ended on it and no other, and the shares withdrawn from it.
func (w *accessWorld) machinesTold(ended, shares []string) {
	w.t.Helper()
	name := map[string]string{}
	for n, c := range w.conns {
		name[c.jti] = n
	}
	want := slices.Sorted(slices.Values(ended))
	var got, grants []string
	for _, ctl := range []*cptest.Socket{w.ctl, w.otherCtl, w.bobCtl} {
		due := slices.DeleteFunc(slices.Clone(ended), func(n string) bool { return w.conns[n].ctl != ctl })
		take := func(pr *wire.PolicyRevoke) {
			grants = append(grants, pr.Grants...)
			for _, id := range pr.PermitIDs {
				n := name[id]
				got, due = append(got, n), but(due, n)
			}
		}
		hear := func(v any) {
			switch v := v.(type) {
			case *wire.PolicyRevoke:
				take(v)
			case *wire.PeerClosed:
				w.peerTold(v, ended)
			}
		}
		for len(due) > 0 || ctl == w.ctl && len(grants) < len(shares) {
			v := ctl.Recv(wait)
			if v == nil {
				w.t.Fatalf("a machine was not told the end of %q; of shares %q, want %q", due, grants, shares)
			}
			hear(v)
		}
		for v := ctl.Recv(0); v != nil; v = ctl.Recv(0) {
			hear(v)
		}
	}
	slices.Sort(got)
	if !slices.Equal(got, want) || !slices.Equal(slices.Sorted(slices.Values(grants)), slices.Sorted(slices.Values(shares))) {
		w.t.Fatalf("the machines were told the end of %q and of shares %q, want %q and %q", got, grants, want, shares)
	}
}

// A page hears that each of its connections was revoked, or its socket closes for good, which says so
// of all of them. The sockets of the rest stay open.
func (w *accessWorld) pagesTold(ended []string) {
	w.t.Helper()
	for _, n := range but(ended, append(between, aliceOrphan, aliceUnopened)...) {
		c := w.conns[n]
		for deadline := time.Now().Add(wait); !c.told; {
			if v, ok := c.sig.Recv(10 * time.Millisecond).(*wire.ConnectionClosed); ok {
				i := slices.IndexFunc(ended, func(n string) bool { return w.conns[n].cid == v.CID })
				if i < 0 || v.Reason != "revoked" {
					w.t.Fatalf("a page was told %+v, with %q ended", v, ended)
				}
				w.conns[ended[i]].told = true
				continue
			}
			if c.sig.CloseCode(0) == wire.SignalingSessionEnded {
				break
			}
			if time.Now().After(deadline) {
				w.t.Fatalf("the page of %s was never told", n)
			}
		}
	}
	for _, n := range between {
		c := w.conns[n]
		if !slices.Contains(ended, n) || c.asker.CloseCode(0) != 0 {
			continue
		}
		for !c.told {
			switch v := c.asker.Recv(wait).(type) {
			case *wire.PeerClosed:
				w.peerTold(v, ended)
			case nil:
				w.t.Fatalf("the machine of %s was never told", n)
			}
		}
	}
	for _, n := range but(w.left(ended), append(between, aliceOrphan, aliceUnopened)...) {
		if code := w.conns[n].sig.CloseCode(0); code != 0 {
			w.t.Fatalf("the socket of %s closed with %d", n, code)
		}
	}
}

// A lease round gives everyone still allowed another lease, and nobody else. There are two, since a
// lease of the second is read after every one of the first.
func (w *accessWorld) extended(ended []string) {
	w.t.Helper()
	due := but(w.left(ended), aliceOrphan, aliceUnopened)
	w.h.Core.Hub.ExtendLeases()
	w.h.Core.Hub.ExtendLeases()
	if got := w.held(); !slices.Equal(got, w.left(ended)) {
		w.t.Fatalf("after a lease round %q are left, want %q", got, w.left(ended))
	}
	for _, ctl := range []*cptest.Socket{w.ctl, w.otherCtl, w.bobCtl} {
		mine := slices.DeleteFunc(slices.Clone(due), func(n string) bool { return w.conns[n].ctl != ctl })
		for wanting := slices.Repeat(mine, 2); len(wanting) > 0; {
			v := ctl.Recv(wait)
			if v == nil {
				w.t.Fatalf("%q were given no further lease", wanting)
			}
			if le, ok := v.(*wire.LeaseExtend); ok {
				i := slices.IndexFunc(mine, func(n string) bool { return w.conns[n].cid == le.CID })
				if i < 0 {
					w.t.Fatalf("a lease was extended that is not one of %q", mine)
				}
				if j := slices.Index(wanting, mine[i]); j >= 0 {
					wanting = slices.Delete(wanting, j, j+1)
				}
			}
		}
	}
}

func (w *accessWorld) asks(b *cptest.Browser, path string) {
	w.t.Helper()
	if r := b.Do(http.MethodPost, path, nil); r.Status != http.StatusNoContent {
		w.t.Fatalf("%s: %d %s", path, r.Status, r.Body)
	}
}

func (w *accessWorld) removed(sub string) {
	w.h.MustAdmin("disallow", "idp", w.h.IdP.Issuer(), sub)
}

func (w *accessWorld) sweepSessions() {
	w.t.Helper()
	if _, err := w.h.Core.Auth.SweepSessions(context.Background()); err != nil {
		w.t.Fatal(err)
	}
}

func (w *accessWorld) leaseRound() { w.h.Core.Hub.ExtendLeases() }

func (w *accessWorld) sweepShares() { w.h.Core.Hub.SweepShares() }

func TestWhatEndsAccessEndsThatAndNoOther(t *testing.T) {
	expireDesk := func(w *accessWorld) {
		w.exec("UPDATE sessions SET idle_expires_at = ? WHERE sid = ?", w.h.Clock.Now().Unix(), w.alice.Principal().Session.SID)
	}
	expireView := func(w *accessWorld) {
		w.exec("UPDATE shares SET not_after = ? WHERE id = ?", w.h.Clock.Now().Unix(), w.view.ID)
	}
	for _, c := range []struct {
		name  string
		event func(*accessWorld)
		// The round of the control plane's that finds it; without one it ends at once.
		round  func(*accessWorld)
		ends   []string
		shares func(*accessWorld) []string
		// What the next lease round finds of the same event.
		later   []string
		rekeyed bool
	}{
		{name: "sign out", event: func(w *accessWorld) { w.asks(w.alice, "/auth/logout") }, ends: atDesk},
		{name: "sign out everywhere", event: func(w *accessWorld) { w.asks(w.phone, "/auth/logout-all") }, ends: alices},
		{name: "sign out the others", event: func(w *accessWorld) { w.asks(w.phone, "/auth/logout-others") }, ends: atDesk},
		{name: "stop trusting the browser", event: func(w *accessWorld) { w.asks(w.alice, "/v1/session/untrust") }, ends: []string{aliceTab}},
		{name: "disconnect the provider signed in with", event: func(w *accessWorld) {
			w.exec("INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES (?, 'alice-other', ?, 1)", w.h.Other.Issuer(), w.aliceID)
			w.asks(w.alice, "/v1/identities/idp/disconnect")
		}, ends: alices},
		{name: "a sign-in expires, at the sweep", event: expireDesk, round: (*accessWorld).sweepSessions, ends: atDesk},
		{name: "a sign-in expires, at the lease round", event: expireDesk, round: (*accessWorld).leaseRound, ends: but(atDesk, aliceUnopened)},
		{name: "every session is revoked by the operator", event: func(w *accessWorld) { w.h.MustAdmin("revoke-sessions", "--all") },
			round: (*accessWorld).leaseRound, ends: but(append(slices.Clone(alices), append(guests, bobOwn)...), aliceUnopened)},
		{name: "the owner's account is disabled, at the session sweep", event: func(w *accessWorld) { w.removed(cptest.Alice.Subject) },
			round: (*accessWorld).sweepSessions, ends: alices, later: append(slices.Clone(guests), between...)},
		{name: "the owner's account is disabled, at the share sweep", event: func(w *accessWorld) { w.removed(cptest.Alice.Subject) },
			round: (*accessWorld).sweepShares, ends: guests, later: append(but(alices, aliceUnopened), between...),
			shares: func(w *accessWorld) []string { return []string{w.view.ID, w.typing.ID, w.carols.ID} }},
		{name: "the owner's account is disabled, at the lease round", event: func(w *accessWorld) { w.removed(cptest.Alice.Subject) },
			round: (*accessWorld).leaseRound, ends: append(but(append(slices.Clone(alices), guests...), aliceUnopened), between...)},
		{name: "a guest's account is disabled, at the session sweep", event: func(w *accessWorld) { w.removed(cptest.Bob.Subject) },
			round: (*accessWorld).sweepSessions, ends: bobs},
		{name: "a guest's account is disabled, at the share sweep", event: func(w *accessWorld) { w.removed(cptest.Bob.Subject) },
			round: (*accessWorld).sweepShares, ends: but(bobs, bobOwn), later: []string{bobOwn},
			shares: func(w *accessWorld) []string { return []string{w.view.ID, w.typing.ID} }},
		{name: "a guest's account is disabled, at the lease round", event: func(w *accessWorld) { w.removed(cptest.Bob.Subject) },
			round: (*accessWorld).leaseRound, ends: bobs},
		{name: "the owner stops sharing", event: func(w *accessWorld) { w.asks(w.alice, "/v1/shares/"+w.view.ID+"/revoke") }, ends: theView,
			shares: func(w *accessWorld) []string { return []string{w.view.ID} }},
		{name: "a guest leaves", event: func(w *accessWorld) { w.asks(w.bob, "/v1/shares/"+w.view.ID+"/leave") }, ends: theView,
			shares: func(w *accessWorld) []string { return []string{w.view.ID} }},
		{name: "a share runs out, at the share sweep", event: expireView, round: (*accessWorld).sweepShares, ends: theView,
			shares: func(w *accessWorld) []string { return []string{w.view.ID} }},
		{name: "a share runs out, at the lease round", event: expireView, round: (*accessWorld).leaseRound, ends: theView},
		{name: "the machine no longer has a share", event: func(w *accessWorld) {
			w.h.Clock.Advance(time.Minute)
			w.reports(item(w.typing), item(w.carols))
			eventually(w.t, "the share to end", func() bool { return w.stored(w.view.ID).State != "active" })
			eventually(w.t, "its connections to end", func() bool { return slices.Equal(w.held(), w.left(theView)) })
		}, ends: theView},
		{name: "a guest who types signed in too long ago", event: func(w *accessWorld) {
			w.exec("UPDATE sessions SET last_auth_at = ? WHERE sid = ?", w.h.Clock.Now().Add(-live.GuestTypeReauth-time.Second).Unix(), w.bob.Principal().Session.SID)
		}, round: (*accessWorld).leaseRound, ends: []string{bobTyping}},
		{name: "a tab is opened again", event: func(w *accessWorld) {
			land(w.t, w.h, mint(w.t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
		}, ends: []string{aliceTab}, rekeyed: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			parallel(t)
			w := accessSetup(t)
			c.event(w)
			if c.round != nil {
				c.round(w)
			}
			if got, want := w.held(), w.left(c.ends); !slices.Equal(got, want) {
				t.Fatalf("left %q, want %q", got, want)
			}
			var shares []string
			if c.shares != nil {
				shares = c.shares(w)
			}
			w.machinesTold(c.ends, shares)
			if c.rekeyed {
				if code := w.conns[aliceTab].sig.CloseCode(wait); code != wire.SignalingReconnect {
					t.Fatalf("the tab before it: its socket closed with %d, want %d", code, wire.SignalingReconnect)
				}
			} else {
				w.pagesTold(c.ends)
			}
			w.extended(append(slices.Clone(c.ends), c.later...))
		})
	}
}

// The machine's own session goes with it, so there is nobody left there to tell of each connection.
func TestARemovedMachineEndsWhatIsOnItAndNoOther(t *testing.T) {
	for name, remove := range map[string]func(*accessWorld){
		"by its owner": func(w *accessWorld) { w.asks(w.alice, revokePath(w.m.ID)) },
		"by itself": func(w *accessWorld) {
			body := leaveBody(w.t, w.m.A.Priv, w.m.ID, w.m.KeyVersion, leaveChallenge(w.t, w.m.A, w.m.ID))
			if r := w.m.A.Post(leavePath(w.m.ID), body); r.Status != http.StatusNoContent {
				w.t.Fatalf("leave: %d %s", r.Status, r.Body)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			parallel(t)
			w := accessSetup(t)
			remove(w)
			if got, want := w.held(), w.left(onAlice); !slices.Equal(got, want) {
				t.Fatalf("left %q, want %q", got, want)
			}
			if code := w.ctl.CloseCode(wait); code != wire.CloseRevoked {
				t.Fatalf("the machine's session closed with %d, want %d", code, wire.CloseRevoked)
			}
			w.pagesTold(onAlice)
			w.extended(onAlice)
		})
	}
}

// controlPlaneRestarts is the control plane started anew on the same database.
func controlPlaneRestarts(t *testing.T, h *cptest.Harness) {
	t.Helper()
	old := h.Core
	old.Hub.Close()
	h.CP.Close()
	tm := cptest.FastTiming
	s := &cptest.Setup{Config: old.Config, Server: &server.Options{HTTPClient: h.IdP.Client(), Now: h.Clock.Now, Timing: &tm}}
	noLeaseRounds(s)
	core, err := server.Open(context.Background(), s.Config, *s.Server)
	if err != nil {
		t.Fatal(err)
	}
	cp := httptest.NewServer(core)
	h.Core, h.CP = core, cp
	t.Cleanup(func() {
		core.Hub.Close()
		cp.CloseClientConnections()
		cp.Close()
		_ = core.Close()
	})
}

func TestAControlPlaneRestartExtendsNothingFromBefore(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	s := w.share(trm2, "terminal.viewer")
	before, _ := w.own(w.alice.Signal(), "auto")
	guest := w.guest(w.bob.Signal(), s).CID
	controlPlaneRestarts(t, w.h)
	w.ctl = w.m.Connect(t, w.h)
	w.snap(item(s))

	sig := w.alice.Signal()
	for _, cid := range []string{before, guest} {
		askRestart(sig, cid)
		w.refusedRestart(sig, cid, "a connection from before the restart")
	}
	after, _ := w.own(sig, "auto")
	w.h.Core.Hub.ExtendLeases()
	if le := cptest.Expect[wire.LeaseExtend](t, w.ctl, wait); le.CID != after {
		t.Fatalf("extended %s, want %s alone", le.CID, after)
	}
	if r := w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("stop sharing: %d %s", r.Status, r.Body)
	}
	if pr := cptest.Expect[wire.PolicyRevoke](t, w.ctl, wait); !slices.Equal(pr.Grants, []string{s.ID}) {
		t.Fatalf("the machine was told %+v, want the end of %s, which ends what its guest has open", pr, s.ID)
	}
}

func TestAMachineThatDoesNotReadHoldsUpNoLeaseRound(t *testing.T) {
	parallel(t)
	w := accessSetup(t)
	w.otherCtl.Drain()
	w.h.Core.Hub.HoldFullEngine(t, w.m.ID)
	done := make(chan struct{})
	go func() {
		defer close(done)
		w.leaseRound()
	}()
	le := cptest.Expect[wire.LeaseExtend](t, w.otherCtl, wait)
	if le.CID == w.conns[machineOut].cid {
		le = cptest.Expect[wire.LeaseExtend](t, w.otherCtl, wait)
	}
	if le.CID != w.conns[aliceOther].cid {
		t.Errorf("the other machine was told %+v, want a lease for its connection", le)
	}
	select {
	case <-done:
	case <-time.After(wait):
		t.Error("the round waits for the machine that does not read")
	}
}
