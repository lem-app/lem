// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package live_test

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The ICE restart: a connection whose signaling socket closed
// is kept as an orphan, and the same user's same sign-in session and tab
// key may take it back on a new socket, after every check of the lease's
// extension passes again.

// restartSetup is sharing on and Alice's machine's engine at version 5.
func restartSetup(t *testing.T, opts ...func(*cptest.Setup)) *sworld {
	t.Helper()
	return appSetup(t, wire.VersionRestart, false, opts...)
}

// noLeaseRounds keeps the lease rounds out of a test: no extension, and no
// check of an orphan, for an hour, so that only the restart's own check
// can catch what changed.
func noLeaseRounds(s *cptest.Setup) {
	tm := *s.Server.Timing
	tm.LeaseExtend, tm.Lease, tm.ShareSweep = time.Hour, 2*time.Hour, time.Hour
	s.Server.Timing = &tm
}

// own opens Alice's connection to trm on sig, established, and returns
// its cid and permit jti.
func (w *sworld) own(sig *cptest.Socket, transport string) (string, string) {
	w.t.Helper()
	cr, jti := w.opened(sig, w.alice.Connections(w.m.ID, trm, transport), true)
	return cr.CID, jti
}

// orphaned closes sig and waits until the hub keeps cid as an orphan.
func (w *sworld) orphaned(sig *cptest.Socket, cid string) {
	w.t.Helper()
	sig.Close()
	eventually(w.t, "the orphan", func() bool { return w.h.Core.Hub.Orphan(cid) })
}

func askRestart(sig *cptest.Socket, cid string) {
	sig.Send(&wire.BrowserConnectionRestart{Envelope: cptest.Env(), CID: cid})
}

// restarted expects the restart of cid accepted: connection.restarting on
// sig, and connection.restart on the engine.
func (w *sworld) restarted(sig *cptest.Socket, cid string) (*wire.ConnectionRestarting, *wire.ConnectionRestart) {
	w.t.Helper()
	rs := cptest.Expect[wire.ConnectionRestarting](w.t, sig, wait)
	if rs.CID != cid {
		w.t.Fatalf("connection.restarting %+v", rs)
	}
	rq := cptest.Expect[wire.ConnectionRestart](w.t, w.ctl, wait)
	if rq.CID != cid {
		w.t.Fatalf("connection.restart %+v", rq)
	}
	return rs, rq
}

// refusedRestart expects the uniform answer on sig, and nothing else
// there; the engine is sent no connection.restart. It returns the permits
// the engine was told were revoked meanwhile.
// revokedOnly waits (up to 5 s) until the engine is sent policy.revoke
// naming jti, and fails on any connection.restart meanwhile and in the
// 300 ms after.
func (w *sworld) revokedOnly(jti, what string) {
	w.t.Helper()
	seen := false
	deadline := time.Now().Add(5 * time.Second)
	for !seen && time.Now().Before(deadline) {
		switch m := w.ctl.Recv(time.Until(deadline)).(type) {
		case *wire.ConnectionRestart:
			w.t.Fatalf("%s: the engine was sent %+v", what, m)
		case *wire.PolicyRevoke:
			seen = slices.Contains(m.PermitIDs, jti)
		}
	}
	if !seen {
		w.t.Fatalf("%s was not revoked on its host", what)
	}
	quiet := time.Now().Add(300 * time.Millisecond)
	for v := w.ctl.Recv(time.Until(quiet)); v != nil; v = w.ctl.Recv(time.Until(quiet)) {
		if m, ok := v.(*wire.ConnectionRestart); ok {
			w.t.Fatalf("%s: the engine was sent %+v", what, m)
		}
	}
}

func (w *sworld) refusedRestart(sig *cptest.Socket, cid, what string) (revoked []string) {
	w.t.Helper()
	v := sig.Recv(wait)
	if e, ok := v.(*wire.BrowserConnectionError); !ok || e.CID != cid || e.Code != "rejected" {
		w.t.Fatalf("%s: got %T %+v, want the uniform connection.error", what, v, v)
	}
	sig.Quiet(200 * time.Millisecond)
	deadline := time.Now().Add(300 * time.Millisecond)
	for v := w.ctl.Recv(time.Until(deadline)); v != nil; v = w.ctl.Recv(time.Until(deadline)) {
		switch m := v.(type) {
		case *wire.ConnectionRestart:
			w.t.Fatalf("%s: the engine was sent %+v", what, m)
		case *wire.PolicyRevoke:
			revoked = append(revoked, m.PermitIDs...)
		}
	}
	return revoked
}

func turnEntries(ice []wire.ICEServer) (urls int, creds bool) {
	for _, s := range ice {
		for _, u := range s.URLs {
			if strings.HasPrefix(u, "turn:") || strings.HasPrefix(u, "turns:") {
				urls++
			}
		}
		if s.Username != "" || s.Credential != "" {
			creds = true
		}
	}
	return urls, creds
}

var offerHP = protocol.EncodeBase64URL(make([]byte, 64))

// A page whose socket closed takes its connection back on its new socket:
// fresh servers for it (the host gets their STUN entries alone, as on
// connection.request for an auto connection), one more offer, answer and
// 100 candidates each way relayed, and the connection is extended again
// once it is established. The orphan was not extended meanwhile.
func TestRestartTakesTheConnectionBackOnANewSocket(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withTURN)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	w.orphaned(sig, cid)
	w.ctl.Drain()

	sig2 := w.alice.Signal()
	askRestart(sig2, cid)
	rs, rq := w.restarted(sig2, cid)
	if n, creds := turnEntries(rs.ICEServers); n == 0 || !creds {
		t.Fatalf("the browser's fresh servers: %+v", rs.ICEServers)
	}
	if n, creds := turnEntries(rq.ICEServers); n != 0 || creds {
		t.Fatalf("the host of an auto connection got relay servers: %+v", rq.ICEServers)
	}
	if w.h.Core.Hub.Orphan(cid) {
		t.Fatal("still an orphan after the restart")
	}

	// The round: one offer relayed to the new socket, one answer to the
	// engine, 100 candidates each way.
	w.ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cid, SDP: "v=0\r\n", HP: offerHP})
	w.ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cid, SDP: "v=0\r\n", HP: offerHP})
	if o := cptest.Expect[wire.ConnectionOffer](t, sig2, wait); o.CID != cid {
		t.Fatalf("offer %+v", o)
	}
	sig2.Quiet(200 * time.Millisecond) // the second offer of the round: dropped
	sig2.Send(&wire.ConnectionAnswer{Envelope: cptest.Env(), CID: cid, SDP: "v=0\r\n"})
	sig2.Send(&wire.ConnectionAnswer{Envelope: cptest.Env(), CID: cid, SDP: "v=0\r\n"})
	if a := cptest.Expect[wire.ConnectionAnswer](t, w.ctl, wait); a.CID != cid {
		t.Fatalf("answer %+v", a)
	}
	cand := "candidate:1 1 udp 1 192.0.2.10 5000 typ host"
	for i := 0; i < live.MaxICEPerCID+1; i++ {
		w.ctl.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cid, Candidate: cand})
	}
	n := 0
	for v := sig2.Recv(300 * time.Millisecond); v != nil; v = sig2.Recv(300 * time.Millisecond) {
		if _, ok := v.(*wire.ConnectionICE); ok {
			n++
		}
	}
	if n != live.MaxICEPerCID {
		t.Fatalf("relayed %d candidates in the restart's round", n)
	}
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
	cptest.Expect[wire.ConnectionEstablished](t, sig2, wait)
	eventually(t, "an extension after the restart", func() bool {
		le, ok := w.ctl.Recv(100 * time.Millisecond).(*wire.LeaseExtend)
		return ok && le.CID == cid
	})
}

// The host's word that a connection's ICE went disconnected reaches the
// socket that holds it, once in 5 s.
func TestDisconnectedReachesTheSocketThatHoldsIt(t *testing.T) {
	parallel(t)
	w := restartSetup(t)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	w.ctl.Send(&wire.ConnectionDisconnected{Envelope: cptest.Env(), CID: cid})
	w.ctl.Send(&wire.ConnectionDisconnected{Envelope: cptest.Env(), CID: cid})
	if d := cptest.Expect[wire.ConnectionDisconnected](t, sig, wait); d.CID != cid {
		t.Fatalf("connection.disconnected %+v", d)
	}
	sig.Quiet(300 * time.Millisecond)
}

// An orphan's connection.disconnected goes nowhere and spends nothing: the
// page that takes the connection back hears the next one at once, not 5 s
// later.
func TestDisconnectedToAnOrphanSpendsNothing(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	w.orphaned(sig, cid)
	w.ctl.Send(&wire.ConnectionDisconnected{Envelope: cptest.Env(), CID: cid})
	time.Sleep(100 * time.Millisecond)
	sig2 := w.alice.Signal()
	askRestart(sig2, cid)
	w.restarted(sig2, cid)
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
	cptest.Expect[wire.ConnectionEstablished](t, sig2, wait)
	w.ctl.Send(&wire.ConnectionDisconnected{Envelope: cptest.Env(), CID: cid})
	if d := cptest.Expect[wire.ConnectionDisconnected](t, sig2, wait); d.CID != cid {
		t.Fatalf("connection.disconnected %+v", d)
	}
}

// a socket of the same session and tab key asking for a
// connection its holder still holds makes the control plane ping the
// holder. A holder that answers is a live page: the restart is refused
// uniformly and nothing changes (the holder keeps the connection, open,
// with everything relayed to it as before). This is what keeps a
// duplicated tab, which copies the tab key, off its twin's connection.
func TestRestartLeavesALiveHolderAlone(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, jti := w.own(sig, "auto")
	twin := w.alice.Signal()
	askRestart(twin, cid)
	revoked := w.refusedRestart(twin, cid, "a restart from a twin while the holder answers")
	if sig.Pings() != 1 {
		t.Fatalf("the holder got %d pings, want the probe's one", sig.Pings())
	}
	if slices.Contains(revoked, jti) || !w.h.Core.Hub.HoldsConn(cid) || w.h.Core.Hub.Orphan(cid) {
		t.Fatal("a refused restart changed the live holder's connection")
	}
	w.ctl.Send(&wire.ConnectionDisconnected{Envelope: cptest.Env(), CID: cid})
	if d := cptest.Expect[wire.ConnectionDisconnected](t, sig, wait); d.CID != cid {
		t.Fatalf("the live holder no longer hears its connection: %+v", d)
	}
	twin.Quiet(200 * time.Millisecond)
	// Its own page restarts it at once: a refused restart does not pace.
	askRestart(sig, cid)
	w.restarted(sig, cid)
}

// A holder that does not answer the probe (a half-open socket: the network
// changed and no FIN reached the control plane) is closed with 4000, its
// connection is an orphan, and the restart takes it; while the probe runs
// the connection is not extended.
func TestRestartTakesOverASilentHolder(t *testing.T) {
	parallel(t)
	w := restartSetup(t)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	sig.Freeze()
	twin := w.alice.Signal()
	w.ctl.Drain()
	askRestart(twin, cid)
	eventually(t, "the probe", func() bool { return w.h.Core.Hub.Probing(cid) })
	// The probe (400 ms) spans at least two lease rounds (150 ms); one
	// extension may have been on its way as it began.
	var rq *wire.ConnectionRestart
	extended := 0
	for w.h.Core.Hub.Probing(cid) {
		switch m := w.ctl.Recv(20 * time.Millisecond).(type) {
		case *wire.LeaseExtend:
			if m.CID == cid && w.h.Core.Hub.Probing(cid) {
				extended++
			}
		case *wire.ConnectionRestart:
			rq = m
		}
	}
	if extended > 1 {
		t.Fatalf("a connection under a restart's probe was extended %d times", extended)
	}
	if rs := cptest.Expect[wire.ConnectionRestarting](t, twin, wait); rs.CID != cid {
		t.Fatalf("connection.restarting %+v", rs)
	}
	if rq == nil {
		rq = cptest.Expect[wire.ConnectionRestart](t, w.ctl, wait)
	}
	if rq.CID != cid {
		t.Fatalf("connection.restart %+v", rq)
	}
	if code := sig.CloseCode(wait); code != wire.SignalingReconnect {
		t.Fatalf("the silent holder closed with %d", code)
	}
	if n := sig.Pings(); n != 1 {
		t.Fatalf("the holder got %d pings, want the probe's one", n)
	}
}

// a socket of another user, or of another sign-in session of
// the same user, never makes the control plane ping the holder: the
// identity checks come before the probe.
func TestRestartProbesOnlyForTheSamePrincipal(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	bobSig := w.bob.Signal()
	askRestart(bobSig, cid)
	w.refusedRestart(bobSig, cid, "another user, the holder live")
	again, _ := w.login("idp", cptest.Alice.Subject)
	againSig := again.Signal()
	askRestart(againSig, cid)
	w.refusedRestart(againSig, cid, "another session, the holder live")
	if n := sig.Pings(); n != 0 {
		t.Fatalf("another principal's restart made the control plane ping the holder %d times", n)
	}
}

// One probe of a holder at a time: a second restart asked while it runs
// shares its result and never pings again.
func TestRestartSharesTheProbe(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	sig.Freeze()
	one, two := w.alice.Signal(), w.alice.Signal()
	askRestart(one, cid)
	eventually(t, "the probe", func() bool { return w.h.Core.Hub.Probing(cid) })
	askRestart(two, cid)
	got := 0
	for _, s := range []*cptest.Socket{one, two} {
		if _, ok := s.Recv(wait).(*wire.ConnectionRestarting); ok {
			got++
		}
	}
	if got != 1 {
		t.Fatalf("%d sockets took the connection", got)
	}
	if n := sig.Pings(); n != 1 {
		t.Fatalf("the holder got %d pings", n)
	}
}

// replaces ends an established connection only within its restart's
// window: while a restart is in flight, or its socket is gone; never once
// the restart completed, nor past RestartInFlight + RestartEvery.
func TestReplacesOnlyWithinTheRestartsWindow(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	fresh := func() (string, string) {
		t.Helper()
		cid, jti := w.own(sig, "auto")
		askRestart(sig, cid)
		w.restarted(sig, cid)
		return cid, jti
	}
	open := func(r *cptest.Response) {
		t.Helper()
		w.opened(sig, r, true)
	}

	cid, jti := fresh() // in flight
	r := connReq(w.alice, w.aliceID, w.m.ID, trm, "", cid)
	w.revokedFirst(jti)
	open(r)

	cid, jti = fresh() // completed
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
	cptest.Expect[wire.ConnectionEstablished](t, sig, wait)
	r = connReq(w.alice, w.aliceID, w.m.ID, trm, "", cid)
	w.kept(cid, jti)
	open(r)

	cid, jti = fresh() // in flight, past the window
	w.h.Core.Hub.ReplaceWindowPassed(cid)
	r = connReq(w.alice, w.aliceID, w.m.ID, trm, "", cid)
	w.kept(cid, jti)
	open(r)
}

// A connection's restarts are bounded, RestartsPerConn per
// ReconnectWindow, since each mints servers outside the limits a new
// connection passes.
func TestRestartBudgetPerConnection(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, jti := w.own(sig, "auto")
	for i := 0; i < live.RestartsPerConn; i++ {
		askRestart(sig, cid)
		w.restarted(sig, cid)
		w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
		cptest.Expect[wire.ConnectionEstablished](t, sig, wait)
		w.h.Core.Hub.RestartedAgo(cid, live.RestartEvery+time.Second)
	}
	askRestart(sig, cid)
	w.refusedRestart(sig, cid, "a restart past the connection's budget")
	// Refused on its own socket after the gate took it: the fallback's
	// replaces ends it at once.
	r := connReq(w.alice, w.aliceID, w.m.ID, trm, "", cid)
	w.revokedFirst(jti)
	w.opened(sig, r, true)
}

// a restart is taken only for the same user, sign-in session
// and tab session and key, from the connection's own socket or one whose
// own is gone, of an established connection; every other answer is the
// uniform one an unknown cid gets, and the connection stays where it is.
func TestRestartOnlyForTheSameSessionAndKey(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, jti := w.own(sig, "auto")
	kept := func(what string, revoked []string) {
		t.Helper()
		if !w.h.Core.Hub.HoldsConn(cid) {
			t.Fatalf("%s ended the connection", what)
		}
		if slices.Contains(revoked, jti) {
			t.Fatalf("%s revoked the connection", what)
		}
	}

	askRestart(sig, token22("unknown cid"))
	w.refusedRestart(sig, token22("unknown cid"), "an unknown cid")

	// Another live socket of the same session: the connection's own page
	// keeps it.
	twin := w.alice.Signal()
	askRestart(twin, cid)
	kept("another live socket", w.refusedRestart(twin, cid, "another live socket of the same session"))

	w.orphaned(sig, cid)
	// Another user.
	bobSig := w.bob.Signal()
	askRestart(bobSig, cid)
	kept("another user", w.refusedRestart(bobSig, cid, "another user"))
	// Another sign-in session of the same user.
	again, _ := w.login("idp", cptest.Alice.Subject)
	againSig := again.Signal()
	askRestart(againSig, cid)
	kept("another session", w.refusedRestart(againSig, cid, "another session of the same user"))

	// The connection's own session takes it back.
	askRestart(twin, cid)
	w.restarted(twin, cid)
}

// token22 is a well-formed cid no connection has.
func token22(label string) string {
	return protocol.EncodeBase64URL([]byte((label + "................")[:16]))
}

// a connection still in its handshake is never restarted,
// and a tab's connection only on a socket of its tab session under its
// key, never on the dashboard's.
func TestRestartOnlyEstablishedAndOnlyTheTabsOwn(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cr, _ := w.opened(sig, w.alice.Connections(w.m.ID, trm, "auto"), false)
	askRestart(sig, cr.CID)
	w.refusedRestart(sig, cr.CID, "a connection in its handshake")

	tw := tabWorld(t, noLeaseRounds)
	tw.reconnect(wire.VersionRestart)
	tw.snap()
	c := land(t, tw.h, mint(t, tw.alice, tw.aliceID, tw.m.ID, trm3, "", ""))
	ts := c.socket()
	tc, _ := tw.opened(ts, c.connectReq("auto"), true)
	dash := tw.alice.Signal()
	askRestart(dash, tc.CID)
	tw.refusedRestart(dash, tc.CID, "a tab's connection on the dashboard's socket")
	// Another tab of the same user and session (another resource's, whose
	// tab host is its own): its own tab session and key.
	other := land(t, tw.h, mint(t, tw.alice, tw.aliceID, tw.m.ID, trm2, "", "")).socket()
	askRestart(other, tc.CID)
	tw.refusedRestart(other, tc.CID, "a tab's connection on another tab's socket")
	// neither made the control plane ping the tab's live socket:
	// the tab session and key are checked before the probe.
	if n := ts.Pings(); n != 0 {
		t.Fatalf("another tab key's restart made the control plane ping the holder %d times", n)
	}
	tw.orphaned(ts, tc.CID)
	askRestart(dash, tc.CID)
	tw.refusedRestart(dash, tc.CID, "a tab's orphan on the dashboard's socket")
	ts2 := c.socket()
	askRestart(ts2, tc.CID)
	tw.restarted(ts2, tc.CID)
}

// before it takes a connection back the control plane checks
// again what the lease's extension checks, against the engine session the
// restart goes to. Here no lease round runs, so only the restart's own
// check can see the user disabled, the session expired or the guest's
// share ended. The answer is the uniform one, and the connection is
// revoked on its host. The session's expiry also reaches the hub by the
// sweep's listener, which revokes an orphan too (its own subtest).
func TestRestartChecksTheAuthorisationAgain(t *testing.T) {
	parallel(t)
	t.Run("the user was disabled", func(t *testing.T) {
		// Written to the store alone: no listener tells the hub, so only
		// the restart's check sees it.
		w := restartSetup(t, noLeaseRounds)
		sig := w.alice.Signal()
		cid, jti := w.own(sig, "auto")
		w.orphaned(sig, cid)
		sig2 := w.alice.Signal()
		w.exec("UPDATE users SET status = 'disabled' WHERE id = ?", w.aliceID)
		askRestart(sig2, cid)
		permits := w.refusedRestart(sig2, cid, "a restart by a disabled user")
		if !slices.Contains(permits, jti) {
			t.Fatalf("the disabled user's connection was not revoked: %v", permits)
		}
		if w.h.Core.Hub.HoldsConn(cid) {
			t.Fatal("the disabled user's connection is still held")
		}
	})
	// The restart's own check sees the session's expiry: no sweep runs in
	// this harness, so nothing else could. The asking socket first makes a
	// round trip, so that its own check at registration (which closes a
	// socket whose session has ended, and revokes nothing) is behind it
	// before the clock moves.
	t.Run("the session expired", func(t *testing.T) {
		w := restartSetup(t, noLeaseRounds)
		sig := w.alice.Signal()
		cid, jti := w.own(sig, "auto")
		w.orphaned(sig, cid)
		sig2 := w.alice.Signal()
		askRestart(sig2, token22("registered"))
		cptest.Expect[wire.BrowserConnectionError](t, sig2, wait)
		w.h.Clock.Advance(w.h.Core.Config.SessionIdle + time.Second)
		askRestart(sig2, cid)
		if v := sig2.Recv(wait); func() bool {
			e, ok := v.(*wire.BrowserConnectionError)
			return !ok || e.CID != cid || e.Code != "rejected"
		}() {
			t.Fatalf("a restart under an expired session: got %T %+v, want the uniform connection.error", v, v)
		}
		w.revokedOnly(jti, "the expired session's connection")
		if w.h.Core.Hub.HoldsConn(cid) {
			t.Fatal("the expired session's connection is still held")
		}
	})
	// The other order: the session's end reaches the hub first (the
	// sweep's listener), while the connection is an orphan. It is revoked
	// on its host and forgotten then, and the session's sockets are closed.
	t.Run("the session expired, its listener first", func(t *testing.T) {
		w := restartSetup(t, noLeaseRounds)
		sig := w.alice.Signal()
		cid, jti := w.own(sig, "auto")
		w.orphaned(sig, cid)
		sig2 := w.alice.Signal()
		w.h.Clock.Advance(w.h.Core.Config.SessionIdle + time.Second)
		if _, err := w.h.Core.Auth.SweepSessions(context.Background()); err != nil {
			t.Fatal(err)
		}
		w.revokedOnly(jti, "the expired session's orphan")
		if w.h.Core.Hub.HoldsConn(cid) {
			t.Fatal("the expired session's orphan is still held")
		}
		if code := sig2.CloseCode(wait); code != wire.SignalingSessionEnded {
			t.Fatalf("the expired session's socket closed with %d", code)
		}
	})
	t.Run("the share ended", func(t *testing.T) {
		w := restartSetup(t, noLeaseRounds)
		s := w.shareFor(trm, "terminal.viewer", time.Hour)
		sig := w.bob.Signal()
		cr := w.guest(sig, s)
		jti, _ := claims(t, cr.Permit)["jti"].(string)
		w.orphaned(sig, cr.CID)
		sig2 := w.bob.Signal()
		w.h.Clock.Advance(2 * time.Hour)
		askRestart(sig2, cr.CID)
		permits := w.refusedRestart(sig2, cr.CID, "a restart past the share's end")
		if !slices.Contains(permits, jti) {
			t.Fatalf("the ended share's connection was not revoked: %v", permits)
		}
	})
}

// an orphan is found by every revocation: signing out ends
// it on its host at once, and no restart takes it back.
func TestOrphanEndsWithTheSession(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, jti := w.own(sig, "auto")
	w.orphaned(sig, cid)
	if r := w.alice.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout: %d %s", r.Status, r.Body)
	}
	_, permits := revocations(w.ctl, 500*time.Millisecond)
	if !slices.Contains(permits, jti) {
		t.Fatalf("sign-out did not revoke the orphan: %v", permits)
	}
	if w.h.Core.Hub.HoldsConn(cid) {
		t.Fatal("the orphan is still held after sign-out")
	}
}

// an orphan ends with every other authority it runs under:
// its machine removed, its share revoked. No restart takes it back after.
func TestOrphanEndsWithItsAuthority(t *testing.T) {
	parallel(t)
	t.Run("the machine is removed", func(t *testing.T) {
		w := restartSetup(t, noLeaseRounds)
		sig := w.alice.Signal()
		cid, _ := w.own(sig, "auto")
		w.orphaned(sig, cid)
		if r := w.alice.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
			t.Fatalf("revoke: %d %s", r.Status, r.Body)
		}
		eventually(t, "the orphan's end", func() bool { return !w.h.Core.Hub.HoldsConn(cid) })
		sig2 := w.alice.Signal()
		askRestart(sig2, cid)
		if e := cptest.Expect[wire.BrowserConnectionError](t, sig2, wait); e.CID != cid {
			t.Fatalf("%+v", e)
		}
	})
	t.Run("the share is revoked", func(t *testing.T) {
		w := restartSetup(t, noLeaseRounds)
		s := w.share(trm, "terminal.viewer")
		sig := w.bob.Signal()
		cr := w.guest(sig, s)
		w.orphaned(sig, cr.CID)
		if r := w.alice.Do(http.MethodPost, "/v1/shares/"+s.ID+"/revoke", nil); r.Status != http.StatusNoContent {
			t.Fatalf("share revoke: %d %s", r.Status, r.Body)
		}
		eventually(t, "the orphan's end", func() bool { return !w.h.Core.Hub.HoldsConn(cr.CID) })
		sig2 := w.bob.Signal()
		askRestart(sig2, cr.CID)
		w.refusedRestart(sig2, cr.CID, "a restart of a revoked share's orphan")
	})
}

// flushed reports, once the engine has received it, a marker sent on sig
// for cid: the hub relays it to the engine's queue behind everything
// queued before, so what reaches ctl ahead of it was queued earlier. It
// may run off the test's goroutine.
func flushed(w *sworld, sig *cptest.Socket, cid, mark string) bool {
	sig.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cid, Candidate: mark})
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		if ice, ok := w.ctl.Recv(time.Until(deadline)).(*wire.ConnectionICE); ok && ice.Candidate == mark {
			return true
		}
	}
	return false
}

// An orphan is never extended, and is forgotten when its lease
// lapses. A lease round is held between its check and its send while the
// socket closes, with the engine's queue flushed before: every
// lease.extend the engine gets after the close was decided after it.
func TestOrphanLapses(t *testing.T) {
	parallel(t)
	w := restartSetup(t)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	held, release := make(chan bool, 1), make(chan struct{})
	var armed atomic.Bool
	armed.Store(true)
	w.h.Core.Hub.LeaseChecked(func() {
		if armed.CompareAndSwap(true, false) {
			held <- flushed(w, sig, cid, "candidate:flush")
			<-release
		}
	})
	select {
	case ok := <-held:
		if !ok {
			close(release)
			t.Fatal("the marker did not reach the engine")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no lease round checked the connection")
	}
	w.orphaned(sig, cid)
	deadline := w.h.Core.Hub.Extended(cid).Add(cptest.FastTiming.Lease + 500*time.Millisecond)
	close(release)
	for time.Now().Before(deadline) {
		if le, ok := w.ctl.Recv(50 * time.Millisecond).(*wire.LeaseExtend); ok && le.CID == cid {
			t.Fatal("an orphan was extended")
		}
	}
	if w.h.Core.Hub.HoldsConn(cid) {
		t.Fatal("an orphan outlived its lease")
	}
	sig2 := w.alice.Signal()
	askRestart(sig2, cid)
	w.refusedRestart(sig2, cid, "a lapsed connection")
}

// a lease round decides the extension again, under the lock,
// when it sends it. A connection that, while the round checked it (the
// checks read the database, unlocked), became an orphan, lost its socket,
// came under a restart's probe or was forgotten is neither extended on
// the engine nor renewed in the hub (a renewed record would let a restart
// take it back past its lapse). Each case changes one of the four things
// the round decides on, inside the hook between its check and its send.
func TestLeaseRoundDecidesAgainUnderTheLock(t *testing.T) {
	parallel(t)
	for _, tc := range []struct {
		name   string
		change func(w *sworld, sig *cptest.Socket, cid string) bool
		held   bool // the hub still holds the connection after
	}{
		{"its socket closes", func(w *sworld, sig *cptest.Socket, cid string) bool {
			sig.Close()
			for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
				if w.h.Core.Hub.Orphan(cid) {
					return true
				}
			}
			return false
		}, true},
		{"an orphan, its socket still open", func(w *sworld, _ *cptest.Socket, cid string) bool {
			w.h.Core.Hub.AsOrphanOnly(cid)
			return true
		}, true},
		{"its socket closed, no orphan yet", func(w *sworld, _ *cptest.Socket, cid string) bool {
			w.h.Core.Hub.AsSocketClosedOnly(cid)
			return true
		}, true},
		{"a probe of its socket under way", func(w *sworld, _ *cptest.Socket, cid string) bool {
			w.h.Core.Hub.AsProbedOnly(cid)
			return true
		}, true},
		{"forgotten, as a revocation does", func(w *sworld, _ *cptest.Socket, cid string) bool {
			w.h.Core.Hub.Forget(cid)
			return true
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := restartSetup(t)
			sig := w.alice.Signal()
			cid, _ := w.own(sig, "auto")
			type result struct {
				ok       bool
				extended time.Time
			}
			changed := make(chan result, 1)
			var armed atomic.Bool
			armed.Store(true)
			w.h.Core.Hub.LeaseChecked(func() {
				if !armed.CompareAndSwap(true, false) {
					return
				}
				// What reaches the engine ahead of the marker was queued
				// before the change.
				ok := flushed(w, sig, cid, "candidate:flush")
				extended := w.h.Core.Hub.Extended(cid)
				changed <- result{ok && tc.change(w, sig, cid), extended}
			})
			var r result
			select {
			case r = <-changed:
				if !r.ok {
					t.Fatal("the change did not happen")
				}
			case <-time.After(5 * time.Second):
				t.Fatal("no lease round checked the connection")
			}
			for deadline := time.Now().Add(3 * cptest.FastTiming.LeaseExtend); time.Now().Before(deadline); {
				if le, ok := w.ctl.Recv(time.Until(deadline)).(*wire.LeaseExtend); ok && le.CID == cid {
					t.Fatal("the round that checked it extended it on the engine")
				}
			}
			if w.h.Core.Hub.HoldsConn(cid) != tc.held {
				t.Fatalf("held: %v, want %v", !tc.held, tc.held)
			}
			if got := w.h.Core.Hub.Extended(cid); tc.held && !got.Equal(r.extended) {
				t.Fatalf("the round renewed its lease in the hub: %v, was %v", got, r.extended)
			}
		})
	}
}

// a restart whose asking socket closes while the restart is
// checked (the database, the servers' minting) takes nothing back: the
// connection stays an orphan, is neither extended on the engine nor
// renewed in the hub, and the engine is asked for no restart. The socket
// closes, and leaves the hub, inside the hook before the take-back.
func TestRestartByAClosedSocketTakesNothingBack(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	w.orphaned(sig, cid)
	sig2 := w.alice.Signal()
	extended := w.h.Core.Hub.Extended(cid)
	gone := make(chan bool, 1)
	w.h.Core.Hub.RestartChecked(func() {
		n := w.h.Core.Hub.BrowserSockets()
		sig2.Close()
		for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
			if w.h.Core.Hub.BrowserSockets() < n {
				gone <- true
				return
			}
		}
		gone <- false
	})
	w.ctl.Drain()
	askRestart(sig2, cid)
	select {
	case ok := <-gone:
		if !ok {
			t.Fatal("the asking socket did not leave the hub")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the restart was not checked")
	}
	for deadline := time.Now().Add(500 * time.Millisecond); time.Now().Before(deadline); {
		switch m := w.ctl.Recv(time.Until(deadline)).(type) {
		case *wire.LeaseExtend:
			if m.CID == cid {
				t.Fatal("a closed socket's restart extended the orphan")
			}
		case *wire.ConnectionRestart:
			if m.CID == cid {
				t.Fatal("a closed socket's restart reached the engine")
			}
		}
	}
	if !w.h.Core.Hub.Orphan(cid) {
		t.Fatal("a closed socket took the orphan back")
	}
	if got := w.h.Core.Hub.Extended(cid); !got.Equal(extended) {
		t.Fatalf("the hub renewed the orphan's lease: %v, was %v", got, extended)
	}
}

// One restart in flight, and none within 5 s of the last.
func TestRestartIsPaced(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	askRestart(sig, cid)
	w.restarted(sig, cid)
	w.h.Core.Hub.RestartedAgo(cid, live.RestartEvery)
	askRestart(sig, cid)
	w.refusedRestart(sig, cid, "a second restart in flight")
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
	cptest.Expect[wire.ConnectionEstablished](t, sig, wait)
	w.h.Core.Hub.RestartedAgo(cid, -live.RestartEvery) // the last one just now
	askRestart(sig, cid)
	w.refusedRestart(sig, cid, "a restart within 5 s of the last")
	w.h.Core.Hub.RestartedAgo(cid, live.RestartEvery+time.Second)
	askRestart(sig, cid)
	w.restarted(sig, cid)
}

// An engine below version 5, or a deployment with sharing off (version 1
// only), gets no restart: the uniform answer, and the connection is kept
// for the page's reconnect, which may name it in replaces.
func TestRestartNeedsVersionFive(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionAppSharing, false, noLeaseRounds)
	sig := w.alice.Signal()
	cid, jti := w.own(sig, "auto")
	w.orphaned(sig, cid)
	sig2 := w.alice.Signal()
	askRestart(sig2, cid)
	w.refusedRestart(sig2, cid, "an engine at version 4")
	if !w.h.Core.Hub.HoldsConn(cid) {
		t.Fatal("the refused restart ended the connection")
	}
	// The fallback's request names it: ended at once on the engine.
	r := connReq(w.alice, w.aliceID, w.m.ID, trm, "", cid)
	if r.Status != http.StatusCreated {
		t.Fatalf("the fallback: %d %s", r.Status, r.Body)
	}
	w.revokedFirst(jti)
	if w.h.Core.Hub.HoldsConn(cid) {
		t.Fatal("the connection given up is still held")
	}

	v1 := setup(t)
	vsig := v1.b.Signal()
	cr, _ := connect(t, v1, vsig)
	v1.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionEstablished](t, vsig, wait)
	askRestart(vsig, cr.CID)
	if e := cptest.Expect[wire.BrowserConnectionError](t, vsig, wait); e.CID != cr.CID || e.Code != "rejected" {
		t.Fatalf("sharing off: %+v", e)
	}
}

// a restart's servers are minted and charged as a new
// connection's: over the relay allowance an auto connection gets STUN
// alone, and a relay-only one is refused, uniformly.
func TestRestartServersFollowTheRelayAllowance(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withAllowance)
	sig := w.alice.Signal()
	auto, _ := w.own(sig, "auto")
	cr, _ := w.opened(sig, w.alice.Connections(w.m.ID, trm2, "relay"), true)
	relayOnly := cr.CID
	m := &alive{t: t, h: w.h}
	m.tick(relay.Interval, relay.Use{Handle: handleFor(&world{b: w.alice}), Bytes: allowance})

	askRestart(sig, auto)
	rs, rq := w.restarted(sig, auto)
	if n, creds := turnEntries(rs.ICEServers); n != 0 || creds {
		t.Fatalf("over the allowance a restart got relay servers: %+v", rs.ICEServers)
	}
	if n, creds := turnEntries(rq.ICEServers); n != 0 || creds {
		t.Fatalf("over the allowance the host got relay servers: %+v", rq.ICEServers)
	}
	askRestart(sig, relayOnly)
	w.refusedRestart(sig, relayOnly, "a relay-only restart over the allowance")
}

// A relay-only connection's host gets the relay on a restart too.
func TestRestartRelayOnlyHostGetsTheRelay(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withTURN)
	sig := w.alice.Signal()
	cr, _ := w.opened(sig, w.alice.Connections(w.m.ID, trm, "relay"), true)
	askRestart(sig, cr.CID)
	_, rq := w.restarted(sig, cr.CID)
	if n, creds := turnEntries(rq.ICEServers); n == 0 || !creds {
		t.Fatalf("the relay-only host got %+v", rq.ICEServers)
	}
}

// A connection that lost its holder (an orphan) belongs to no socket
// until a restart takes it back, even while the old socket is still open:
// a restart's probe marks a silent holder's connections orphans before
// its close runs. Nothing the engine or the control plane sends about the
// connection reaches the old socket, and nothing the old socket sends
// about it reaches the engine or the audit. What the engine's word does to
// the connection itself still happens: its error or close forgets it, and
// its error is audited.
func TestNothingRelayedToAConnectionThatLostItsHolder(t *testing.T) {
	parallel(t)
	const cand = "candidate:1 1 udp 1 192.0.2.1 9 typ host"
	type orphan struct {
		w   *sworld
		sig *cptest.Socket // the old holder, still open
		cid string
		s   wire.ShareView // a guest's share; zero for the owner's
	}
	forgotten := func(t *testing.T, o orphan) {
		t.Helper()
		eventually(t, "the orphan forgotten", func() bool { return !o.w.h.Core.Hub.HoldsConn(o.cid) })
	}
	toBrowser := []struct {
		name  string
		send  func(o orphan)
		after func(t *testing.T, o orphan) // what must still happen
	}{
		{"connection.offer", func(o orphan) {
			o.w.ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: o.cid, SDP: "v=0\r\n", HP: offerHP})
		}, nil},
		{"connection.ice", func(o orphan) {
			o.w.ctl.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: o.cid, Candidate: cand})
		}, nil},
		{"connection.established", func(o orphan) {
			o.w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: o.cid})
		}, nil},
		{"connection.error", func(o orphan) {
			o.w.ctl.Send(&wire.EngineConnectionError{Envelope: cptest.Env(), CID: o.cid, Code: "rejected", Reason: "lease"})
		}, func(t *testing.T, o orphan) {
			forgotten(t, o)
			evs, err := o.w.h.Core.DB.AuditEvents(t.Context(), audit.PermitRejectedByHost)
			if err != nil || len(evs) != 1 || evs[0].Reason != "lease" {
				t.Fatalf("the host's refusal of the orphan audited as %+v %v, want one event with reason lease", evs, err)
			}
		}},
		{"connection.closed", func(o orphan) {
			o.w.ctl.Send(&wire.ConnectionClosed{Envelope: cptest.Env(), CID: o.cid, Reason: "peer"})
		}, forgotten},
		{"connection.disconnected", func(o orphan) {
			o.w.ctl.Send(&wire.ConnectionDisconnected{Envelope: cptest.Env(), CID: o.cid})
		}, nil},
		{"connection.closed on Stop sharing", func(o orphan) {
			if r := o.w.alice.Do(http.MethodPost, "/v1/shares/"+o.s.ID+"/revoke", nil); r.Status != http.StatusNoContent {
				o.w.t.Fatalf("stop sharing: %d %s", r.Status, r.Body)
			}
		}, nil},
		{"connection.closed on the machine's removal", func(o orphan) {
			if r := o.w.alice.Do(http.MethodPost, "/v1/machines/"+o.w.m.ID+"/revoke", nil); r.Status != http.StatusNoContent {
				o.w.t.Fatalf("remove the machine: %d %s", r.Status, r.Body)
			}
		}, nil},
	}
	toEngine := []struct {
		name string
		send func(o orphan)
	}{
		{"connection.answer", func(o orphan) {
			o.sig.Send(&wire.ConnectionAnswer{Envelope: cptest.Env(), CID: o.cid, SDP: "v=0\r\n"})
		}},
		{"connection.ice", func(o orphan) {
			o.sig.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: o.cid, Candidate: cand})
		}},
		{"connection.client_error", func(o orphan) {
			o.sig.Send(&wire.ConnectionClientError{Envelope: cptest.Env(), CID: o.cid, Code: "host_identity_check_failed"})
		}},
	}
	setup := func(t *testing.T, guest bool) orphan {
		t.Helper()
		w := restartSetup(t, noLeaseRounds)
		o := orphan{w: w}
		if guest {
			o.s = w.share(trm, "terminal.viewer")
			o.sig = w.bob.Signal()
			o.cid = w.guest(o.sig, o.s).CID
		} else {
			o.sig = w.alice.Signal()
			o.cid, _ = w.own(o.sig, "auto")
		}
		w.h.Core.Hub.AsOrphanOnly(o.cid)
		return o
	}
	for _, who := range []string{"owner", "guest"} {
		for _, tc := range toBrowser {
			if tc.name == "connection.closed on Stop sharing" && who == "owner" {
				continue
			}
			t.Run(who+", engine to browser, "+tc.name, func(t *testing.T) {
				t.Parallel()
				o := setup(t, who == "guest")
				tc.send(o)
				if v := o.sig.Recv(500 * time.Millisecond); v != nil {
					t.Fatalf("the old holder's socket got %T %+v, want nothing", v, v)
				}
				if tc.after != nil {
					tc.after(t, o)
				}
			})
		}
		for _, tc := range toEngine {
			t.Run(who+", browser to engine, "+tc.name, func(t *testing.T) {
				t.Parallel()
				o := setup(t, who == "guest")
				before, err := o.w.h.Core.DB.AuditEvents(t.Context(), audit.ConnectionClientErr)
				if err != nil {
					t.Fatal(err)
				}
				tc.send(o)
				for deadline := time.Now().Add(500 * time.Millisecond); time.Now().Before(deadline); {
					switch m := o.w.ctl.Recv(time.Until(deadline)).(type) {
					case nil:
						deadline = time.Now()
					case *wire.ConnectionAnswer, *wire.ConnectionICE:
						t.Fatalf("the engine got %T %+v from the old holder, want nothing", m, m)
					}
				}
				after, err := o.w.h.Core.DB.AuditEvents(t.Context(), audit.ConnectionClientErr)
				if err != nil {
					t.Fatal(err)
				}
				if len(after) != len(before) {
					t.Fatalf("the old holder's connection.client_error was audited (%d events, want %d)", len(after), len(before))
				}
			})
		}
	}
}

// The engine's established for a restart whose asking socket went away
// still completes that restart, though nothing is relayed to the orphan:
// it is no longer in flight, so the page's next socket takes it back as
// soon as the restart pacing allows, rather than after RestartInFlight.
func TestRestartCompletesForAnOrphan(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	askRestart(sig, cid)
	w.restarted(sig, cid)
	w.orphaned(sig, cid)
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
	eventually(t, "the restart completed", func() bool { return !w.h.Core.Hub.Restarting(cid) })
	w.h.Core.Hub.RestartedAgo(cid, live.RestartEvery+time.Second)
	sig2 := w.alice.Signal()
	askRestart(sig2, cid)
	w.restarted(sig2, cid)
}

// turnHandle is the relay handle the TURN credentials in ice are for, ""
// with none.
func turnHandle(ice []wire.ICEServer) string {
	for _, s := range ice {
		if _, h, ok := strings.Cut(s.Username, ":"); ok {
			return h
		}
	}
	return ""
}

// A guest's restart is charged to the guest's shared pool, as the
// connection itself was: its fresh relay credentials are under Bob's
// shared handle, never his own; with the shared pool spent, an auto one
// restarts on STUN alone and a relay-only one is refused.
func TestGuestRestartFollowsTheSharedPool(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withAllowance, noLeaseRounds, cptest.WithPlans(plan(map[string]string{"guest_connections": "8"})))
	s1, s2 := w.share(trm, "terminal.viewer"), w.share(trm2, "terminal.viewer")
	sig := w.bob.Signal()
	first, second := w.guest(sig, s1).CID, w.guest(sig, s2).CID
	cr, _ := w.opened(sig, w.bob.GuestConnection(s1.ID, w.m.ID, s1.Resource, "relay"), true)
	relayOnly := cr.CID
	shared := turn.SharedHandle(turnSecret, w.bobID)
	m := &alive{t: t, h: w.h}
	m.tick(relay.Interval)
	askRestart(sig, first)
	if rs, _ := w.restarted(sig, first); turnHandle(rs.ICEServers) != shared {
		t.Fatalf("Bob's guest restart got relay handle %q, want his shared handle %q (his own is %q)",
			turnHandle(rs.ICEServers), shared, turn.Handle(turnSecret, w.bobID))
	}
	m.tick(relay.Interval, relay.Use{Handle: shared, Bytes: allowance})
	askRestart(sig, second)
	if rs, _ := w.restarted(sig, second); turnHandle(rs.ICEServers) != "" {
		t.Fatalf("the shared pool spent: a guest auto restart got relay handle %q, want STUN only", turnHandle(rs.ICEServers))
	}
	askRestart(sig, relayOnly)
	w.refusedRestart(sig, relayOnly, "the shared pool spent: a guest relay-only restart")
}

// A relay-only restart needs a relay the meter vouches for: with the
// meter silent past relay.StaleAfter it is refused, as a new relay-only
// connection is.
func TestRelayOnlyRestartRefusedWithTheMeterSilent(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withAllowance, noLeaseRounds)
	sig := w.alice.Signal()
	(&alive{t: t, h: w.h}).tick(0)
	cr, _ := w.opened(sig, w.alice.Connections(w.m.ID, trm, "relay"), true)
	w.h.Clock.Advance(relay.StaleAfter + time.Second)
	askRestart(sig, cr.CID)
	w.refusedRestart(sig, cr.CID, "a relay-only restart with the meter silent")
}

// lockedLog is a log destination the hub's goroutines may write while the
// test reads it.
type lockedLog struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// A restart's log line holds the connection's ID, the outcome and, for a
// refusal, one fixed code: no user, session, address or other text.
func TestRestartLogHoldsOnlyTheCIDAndAFixedCode(t *testing.T) {
	// Serial: it captures slog's default logger, which every hub logs to.
	var logs lockedLog
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	bobs := w.bob.Signal()
	askRestart(bobs, cid)
	w.refusedRestart(bobs, cid, "Bob asks for Alice's connection")
	askRestart(sig, cid)
	w.restarted(sig, cid)

	codes := map[string]bool{"gate": true, "holder_live": true, "engine_version": true, "not_allowed": true,
		"budget": true, "relay": true, "ended": true}
	outcomes := map[string]int{}
	for _, line := range strings.Split(strings.TrimSpace(logs.String()), "\n") {
		var rec map[string]any
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("log line %q: %v", line, err)
		}
		if rec["msg"] != "cp: restart" {
			continue
		}
		outcome, _ := rec["outcome"].(string)
		outcomes[outcome]++
		for k, v := range rec {
			switch k {
			case "time", "level", "msg", "outcome":
			case "cid":
				if v != cid {
					t.Errorf("a restart line names cid %v, want %s", v, cid)
				}
			case "reason":
				if s, _ := v.(string); outcome != "refused" || !codes[s] {
					t.Errorf("a restart line (%s) has reason %v, want one of the fixed codes on a refusal only", outcome, v)
				}
			default:
				t.Errorf("a restart line has %q = %v, want only cid, outcome and reason", k, v)
			}
		}
	}
	if outcomes["refused"] != 1 || outcomes["accepted"] != 1 {
		t.Fatalf("restart lines by outcome %v, want one refused and one accepted", outcomes)
	}
}

// A guest's orphan holds no place under the guest limits, as before
// orphans were kept; taking one back holds a place again, so it is
// refused when the guest's other connections fill the limit.
func TestRestartKeepsTheGuestLimits(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds, cptest.WithPlans(plan(map[string]string{"guest_connections": "8"})))
	s := w.share(trm, "terminal.viewer")
	sig := w.bob.Signal()
	first := w.guest(sig, s)
	w.guest(sig, s)
	w.orphaned(sig, first.CID)
	sig2 := w.bob.Signal()
	w.guest(sig2, s)
	w.guest(sig2, s)
	askRestart(sig2, first.CID)
	w.refusedRestart(sig2, first.CID, "a guest's orphan taken back past the per-person limit")
}

// a socket that answered a restart's probe is not probed
// again for RestartProbeCooldown: a twin asking again is refused at once,
// with no ping, so repeated asks can neither keep the holder's extension
// suspended nor fish for a late pong.
func TestRestartProbeCooldown(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	twin := w.alice.Signal()
	for i := 0; i < 3; i++ {
		askRestart(twin, cid)
		w.refusedRestart(twin, cid, "a twin's restart while the holder answers")
	}
	if n := sig.Pings(); n != 1 {
		t.Fatalf("the live holder was pinged %d times within the cooldown, want 1", n)
	}
	if w.h.Core.Hub.Probing(cid) || !w.h.Core.Hub.HoldsConn(cid) || w.h.Core.Hub.Orphan(cid) {
		t.Fatal("refused restarts changed the live holder's connection")
	}
}

// A restart's probe runs off the asking socket's read loop: two sockets of
// one session, each asking for the connection the other holds, each still
// answer the other's ping. Both are refused, and neither is closed.
func TestRestartProbeKeepsTheAskerReading(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	one, two := w.alice.Signal(), w.alice.Signal()
	cid1, _ := w.own(one, "auto")
	cid2, _ := w.own(two, "auto")
	askRestart(one, cid2)
	askRestart(two, cid1)
	w.refusedRestart(one, cid2, "a restart of a live twin's connection")
	w.refusedRestart(two, cid1, "a restart of a live twin's connection")
	for _, s := range []*cptest.Socket{one, two} {
		if code := s.CloseCode(200 * time.Millisecond); code != 0 {
			t.Fatalf("a socket asking for its twin's connection was closed (%d)", code)
		}
	}
	for _, cid := range []string{cid1, cid2} {
		if !w.h.Core.Hub.HoldsConn(cid) || w.h.Core.Hub.Orphan(cid) {
			t.Fatalf("%s was taken from its live socket", cid)
		}
	}
}

// After one probe a restart never registers another: a restart that shared
// a probe and finds the connection taken by another socket meanwhile is
// refused without a probe of that socket (none left behind, none run).
func TestRestartProbesOnce(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	sig.Freeze()
	one, two := w.alice.Signal(), w.alice.Signal()
	// The restart that shared the probe goes on only once the one that
	// ran it took the connection, and with its pacing cleared, so that it
	// meets a live holder on its second pass.
	w.h.Core.Hub.RestartProbed(func(start bool) {
		if start {
			return
		}
		for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
			if !w.h.Core.Hub.Orphan(cid) {
				break
			}
		}
		w.h.Core.Hub.ClearRestart(cid)
	})
	askRestart(one, cid)
	eventually(t, "the probe", func() bool { return w.h.Core.Hub.Probing(cid) })
	askRestart(two, cid)
	if rs := cptest.Expect[wire.ConnectionRestarting](t, one, wait); rs.CID != cid {
		t.Fatalf("connection.restarting %+v", rs)
	}
	if rq := cptest.Expect[wire.ConnectionRestart](t, w.ctl, wait); rq.CID != cid {
		t.Fatalf("connection.restart %+v", rq)
	}
	w.refusedRestart(two, cid, "a second pass that meets a live holder")
	time.Sleep(100 * time.Millisecond)
	if w.h.Core.Hub.Probing(cid) {
		t.Fatal("a probe was left registered and never run")
	}
	if n := one.Pings(); n != 0 {
		t.Fatalf("the new holder was probed %d times by a restart that had probed already", n)
	}
}

// A connection's restart budget is dropped when the connection ends.
func TestRestartBudgetEndsWithTheConnection(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	askRestart(sig, cid)
	w.restarted(sig, cid)
	if n := w.h.Core.Hub.RestartBudgets(); n != 1 {
		t.Fatalf("%d restart budgets", n)
	}
	w.ctl.Send(&wire.ConnectionClosed{Envelope: cptest.Env(), CID: cid, Reason: "peer"})
	cptest.Expect[wire.ConnectionClosed](t, sig, wait)
	w.h.Core.Hub.Sweep()
	if n := w.h.Core.Hub.RestartBudgets(); n != 0 {
		t.Fatalf("%d restart budgets outlive their connections", n)
	}
}

// A restart refused on the connection's own live socket after the gate
// took it (here: an engine at version 4, today's whole population) leaves
// the fallback able to end it: its replaces revokes the old connection at
// once instead of leaving it to the engine's ICE failure.
func TestRestartRefusedOnItsOwnSocketCanBeReplaced(t *testing.T) {
	parallel(t)
	w := appSetup(t, wire.VersionAppSharing, false, noLeaseRounds)
	sig := w.alice.Signal()
	cid, jti := w.own(sig, "auto")
	askRestart(sig, cid)
	w.refusedRestart(sig, cid, "an engine at version 4")
	r := connReq(w.alice, w.aliceID, w.m.ID, trm, "", cid)
	if r.Status != http.StatusCreated {
		t.Fatalf("the fallback: %d %s", r.Status, r.Body)
	}
	w.revokedFirst(jti)
	if w.h.Core.Hub.HoldsConn(cid) {
		t.Fatal("the connection given up is still held")
	}
}

// only a pong that echoes the probe's own ping counts: a
// holder whose pongs carry anything else is silent, and is taken over.
func TestRestartProbeNeedsItsOwnPong(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	sig.OtherPongs()
	twin := w.alice.Signal()
	askRestart(twin, cid)
	if rs := cptest.Expect[wire.ConnectionRestarting](t, twin, wait); rs.CID != cid {
		t.Fatalf("a pong with another payload counted as the holder's answer: %+v", rs)
	}
}

// a silent holder's other established connections, which no
// restart asked for, become orphans with it: never extended, and found by
// every revocation.
func TestSilentHolderOrphansItsOtherConnections(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	other, otherJTI := w.own(sig, "auto")
	sig.Freeze()
	twin := w.alice.Signal()
	askRestart(twin, cid)
	w.restarted(twin, cid)
	if !w.h.Core.Hub.Orphan(other) {
		t.Fatal("the silent holder's other connection is not an orphan")
	}
	if r := w.alice.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout: %d %s", r.Status, r.Body)
	}
	_, permits := revocations(w.ctl, 500*time.Millisecond)
	if !slices.Contains(permits, otherJTI) || w.h.Core.Hub.HoldsConn(other) {
		t.Fatalf("sign-out did not revoke the silent holder's other connection: %v", permits)
	}
}

// a revocation during the probe's wait refuses the restart:
// the machine is removed while the control plane waits on the holder.
func TestRestartRevokedDuringTheProbe(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	sig.Freeze()
	twin := w.alice.Signal()
	askRestart(twin, cid)
	eventually(t, "the probe", func() bool { return w.h.Core.Hub.Probing(cid) })
	if r := w.alice.Do(http.MethodPost, revokePath(w.m.ID), nil); r.Status != http.StatusNoContent {
		t.Fatalf("revoke: %d %s", r.Status, r.Body)
	}
	for {
		switch m := twin.Recv(wait).(type) {
		case *wire.BrowserConnectionError:
			if m.CID != cid || m.Code != "rejected" {
				t.Fatalf("%+v", m)
			}
			if w.h.Core.Hub.HoldsConn(cid) {
				t.Fatal("the removed machine's connection is still held")
			}
			return
		case *wire.ConnectionRestarting:
			t.Fatalf("a restart taken during the probe after the machine was removed: %+v", m)
		case nil:
			t.Fatal("no answer to the restart")
		}
	}
}
