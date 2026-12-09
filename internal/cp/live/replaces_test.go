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
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A connection request's replaces (connection.ts, 14; schema.json): the
// attempt a page gave up before it connected stops counting at once. The
// field report of 2026-12-08: a guest whose path needs the relay-only
// fallback had the app open in the Workspace; his own tab's request was
// refused guest_connections_per_person, because the Workspace's own
// fallback had left its abandoned 'auto' attempt counted until its host's
// handshake timed out. Only the caller's own attempt is ever replaced: the
// same user, session, tab session and key, machine, resource and share,
// never one that connected; anything else is ignored without a word.

// connReq is b's POST /v1/connections from a page built for userID, to
// resource (under share when not ""), naming replaces when not "".
func connReq(b *cptest.Browser, userID, machineID, resource, share, replaces string) *cptest.Response {
	body := map[string]string{"user_id": userID, "machine_id": machineID, "resource": resource,
		"fp_b": protocol.EncodeBase64URL(token.Random(32)), "transport": "auto"}
	if share != "" {
		body["share_id"] = share
	}
	if replaces != "" {
		body["replaces"] = replaces
	}
	return b.Do(http.MethodPost, "/v1/connections", body)
}

// opened opens r's connection on sig and waits for its connection.request
// on the engine; established has the engine report it established too. It
// returns the connection and its permit's jti.
func (w *sworld) opened(sig *cptest.Socket, r *cptest.Response, established bool) (wire.ConnectionCreateResponse, string) {
	w.t.Helper()
	if r.Status != http.StatusCreated {
		w.t.Fatalf("connection: %d %s", r.Status, r.Body)
	}
	cr := cptest.Body[wire.ConnectionCreateResponse](w.t, r, "connection.create.response")
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	if req := cptest.Expect[wire.ConnectionRequest](w.t, w.ctl, wait); req.CID != cr.CID {
		w.t.Fatalf("connection.request %+v", req)
	}
	if established {
		w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cr.CID})
		cptest.Expect[wire.ConnectionEstablished](w.t, sig, wait)
	}
	jti, _ := claims(w.t, cr.Permit)["jti"].(string)
	return cr, jti
}

// kept fails unless the hub still holds cid and its engine was told of no
// revocation of jti.
func (w *sworld) kept(cid, jti string) {
	w.t.Helper()
	_, permits := revocations(w.ctl, 300*time.Millisecond)
	if slices.Contains(permits, jti) {
		w.t.Fatalf("SECURE: a replaces that was not the caller's own attempt revoked %s on the engine", cid)
	}
	if !w.h.Core.Hub.HoldsConn(cid) {
		w.t.Fatalf("SECURE: a replaces that was not the caller's own attempt ended %s", cid)
	}
}

// revokedFirst fails unless the engine's next message is policy.revoke
// naming jti: a replace revokes before the request is answered (and the
// connection it created is opened before FastTiming's handshake prunes it).
func (w *sworld) revokedFirst(jti string) {
	w.t.Helper()
	if pr := cptest.Expect[wire.PolicyRevoke](w.t, w.ctl, wait); !slices.Contains(pr.PermitIDs, jti) {
		w.t.Fatalf("policy.revoke %v does not name the replaced attempt's permit %s", pr.PermitIDs, jti)
	}
}

// perPerson fails unless r is the guest's own two connections' limit.
func perPerson(t *testing.T, r *cptest.Response, what string) {
	t.Helper()
	if r.Status != http.StatusTooManyRequests || limitOf(t, r) != "guest_connections_per_person" {
		t.Fatalf("%s: %d %s", what, r.Status, r.Body)
	}
}

// connectWith is the tab's POST /__lem/tab/connections naming sent as
// replaces (none when ""), its signature over fp_b, transport and, when
// signReplaces, replaces after them.
func (c *tabClient) connectWith(replaces, sent string, signReplaces bool) *cptest.Response {
	c.t.Helper()
	n := c.nonce()
	fp := protocol.EncodeBase64URL(token.Random(32))
	fields := []string{n, fp, "auto"}
	if signReplaces {
		fields = append(fields, replaces)
	}
	body := map[string]string{"fp_b": fp, "transport": "auto", "nonce": n, "jkt": c.key.jkt,
		"sig": c.key.sign(c.t, signed("connect", c.origin(), fields...))}
	if sent != "" {
		body["replaces"] = sent
	}
	return c.do(http.MethodPost, "/__lem/tab/connections", body, nil)
}

// The guest's Workspace holds his connection and the attempt its fallback
// gave up: a third is refused, but the fallback's own request, naming that
// attempt, is created, and the attempt's permit is revoked on the engine
// at once. An owner's attempt is replaced as a guest's is.
func TestReplacesEndsTheAttemptGivenUp(t *testing.T) {
	w := sharingSetup(t, false, cptest.WithPlans(plan(map[string]string{"guest_connections": "8"})))
	s := w.share(trm, "terminal.viewer")
	sig := w.bob.Signal()
	w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), true)
	gave, gaveJTI := w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), false)
	perPerson(t, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), "precondition: a third, naming nothing")
	r := connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, gave.CID)
	if r.Status != http.StatusCreated {
		t.Fatalf("the fallback naming the attempt it gave up: %d %s", r.Status, r.Body)
	}
	w.revokedFirst(gaveJTI)
	if w.h.Core.Hub.HoldsConn(gave.CID) {
		t.Fatal("the attempt given up is still held")
	}
	w.opened(sig, r, true)

	asig := w.alice.Signal()
	mine, mineJTI := w.opened(asig, connReq(w.alice, w.aliceID, w.m.ID, trm2, "", ""), false)
	r = connReq(w.alice, w.aliceID, w.m.ID, trm2, "", mine.CID)
	if r.Status != http.StatusCreated {
		t.Fatalf("the owner's: %d %s", r.Status, r.Body)
	}
	w.revokedFirst(mineJTI)
	if w.h.Core.Hub.HoldsConn(mine.CID) {
		t.Fatal("the owner's attempt given up is still held")
	}
}

// The same from a tab (ADR-0014 §5.2), beside the guest's Workspace. SECURE:
// replaces is signed: added to a body signed without it, or dropped from
// one signed with it, the request is the uniform not_found and nothing is
// replaced.
func TestTabReplacesIsSigned(t *testing.T) {
	w := tabWorld(t)
	s := w.share(trm3, "terminal.viewer")
	c := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm3, s.ID, ""))
	ts := c.socket()
	sig := w.bob.Signal()
	w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm3, s.ID, ""), true)
	gave, gaveJTI := w.opened(ts, c.connectReq("auto"), false)
	perPerson(t, c.connectReq("auto"), "precondition: the tab's third, naming nothing")
	if r := c.connectWith(gave.CID, gave.CID, false); r.Error() != "not_found" {
		t.Fatalf("SECURE: replaces added to a body signed without it: %d %s", r.Status, r.Body)
	}
	if r := c.connectWith(gave.CID, "", true); r.Error() != "not_found" {
		t.Fatalf("SECURE: replaces dropped from a body signed with it: %d %s", r.Status, r.Body)
	}
	w.kept(gave.CID, gaveJTI)
	r := c.connectWith(gave.CID, gave.CID, true)
	if r.Status != http.StatusCreated {
		t.Fatalf("the tab's fallback naming its attempt: %d %s", r.Status, r.Body)
	}
	w.revokedFirst(gaveJTI)
	w.opened(ts, r, true)
}

// SECURE: replaces ends only the caller's own attempt. Naming another
// user's connection, another session's, one made another way (the
// dashboard's from a tab, a tab's from the dashboard, a tab connection
// under another key), one to another resource, one under another share,
// one to the same resource id on another machine, or one that connected,
// replaces nothing: that connection is kept and still counted, and the
// request is decided as if it named nothing.
func TestReplacesOnlyTheCallersOwnAttempt(t *testing.T) {
	guestPlan := cptest.WithPlans(plan(map[string]string{"guest_connections": "8"}))

	t.Run("another user's", func(t *testing.T) {
		w := sharingSetup(t, false, guestPlan)
		s := w.share(trm, "terminal.viewer")
		carol, carolID := w.login("idp", cptest.Carol.Subject)
		cv, ctok := w.invite(trm, "terminal.viewer", "")
		w.accept(carol, ctok)
		if r, _ := w.confirm(w.alice, cv.ID, succeeded); r.Status != http.StatusOK {
			t.Fatalf("Carol's share: %d %s", r.Status, r.Body)
		}
		cs := w.stored(cv.ID)
		w.snap(item(s), grantOf(cs))
		theirs, theirsJTI := w.opened(carol.Signal(), connReq(carol, carolID, w.m.ID, trm, cv.ID, ""), false)
		sig := w.bob.Signal()
		w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), true)
		w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), true)
		perPerson(t, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, theirs.CID), "SECURE: Bob naming Carol's attempt")
		w.kept(theirs.CID, theirsJTI)
	})

	t.Run("another session's", func(t *testing.T) {
		w := sharingSetup(t, false, guestPlan)
		s := w.share(trm, "terminal.viewer")
		other, _ := w.login("idp", cptest.Bob.Subject)
		theirs, theirsJTI := w.opened(other.Signal(), connReq(other, w.bobID, w.m.ID, trm, s.ID, ""), false)
		sig := w.bob.Signal()
		w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), true)
		perPerson(t, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, theirs.CID), "SECURE: naming another session's attempt")
		w.kept(theirs.CID, theirsJTI)
	})

	t.Run("another resource's", func(t *testing.T) {
		w := sharingSetup(t, false, guestPlan)
		s := w.share(trm, "terminal.viewer")
		s2 := w.give(w.bob, trm2, "terminal.viewer")
		w.snap(item(s), item(s2))
		sig := w.bob.Signal()
		theirs, theirsJTI := w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm2, s2.ID, ""), false)
		w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), true)
		w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), true)
		perPerson(t, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, theirs.CID), "SECURE: naming an attempt to another terminal")
		w.kept(theirs.CID, theirsJTI)
		// The owner's own, likewise.
		asig := w.alice.Signal()
		mine, mineJTI := w.opened(asig, connReq(w.alice, w.aliceID, w.m.ID, trm3, "", ""), false)
		if r := connReq(w.alice, w.aliceID, w.m.ID, trm2, "", mine.CID); r.Status != http.StatusCreated {
			t.Fatalf("the owner's: %d %s", r.Status, r.Body)
		}
		w.kept(mine.CID, mineJTI)
	})

	t.Run("one that connected", func(t *testing.T) {
		w := sharingSetup(t, false, guestPlan)
		s := w.share(trm, "terminal.viewer")
		sig := w.bob.Signal()
		up, upJTI := w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), true)
		w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), true)
		perPerson(t, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, up.CID), "SECURE: naming a connection that connected")
		w.kept(up.CID, upJTI)
	})

	t.Run("the dashboard's, from a tab", func(t *testing.T) {
		w := tabWorld(t)
		s := w.share(trm3, "terminal.viewer")
		c := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm3, s.ID, ""))
		c.socket()
		sig := w.bob.Signal()
		theirs, theirsJTI := w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm3, s.ID, ""), false)
		w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm3, s.ID, ""), true)
		perPerson(t, c.connectWith(theirs.CID, theirs.CID, true), "SECURE: a tab naming the dashboard's attempt")
		w.kept(theirs.CID, theirsJTI)
	})

	t.Run("a tab's, from the dashboard", func(t *testing.T) {
		w := tabWorld(t)
		s := w.share(trm3, "terminal.viewer")
		c := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm3, s.ID, ""))
		theirs, theirsJTI := w.opened(c.socket(), c.connectReq("auto"), false)
		sig := w.bob.Signal()
		w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm3, s.ID, ""), true)
		perPerson(t, connReq(w.bob, w.bobID, w.m.ID, trm3, s.ID, theirs.CID), "SECURE: the dashboard naming a tab's attempt")
		w.kept(theirs.CID, theirsJTI)
	})

	t.Run("a tab's under another key", func(t *testing.T) {
		// A re-key's teardown ends what the old key made; the moment before
		// it is held still here: the attempt is recorded as another key's
		// just before the request's replaces is decided.
		// No lease round meanwhile: its check would end the attempt for its
		// key (as the teardown does), and only the replace is judged here.
		w := tabWorld(t, func(s *cptest.Setup) {
			tm := *s.Server.Timing
			tm.LeaseExtend, tm.Lease = time.Hour, 2*time.Hour
			s.Server.Timing = &tm
		})
		s := w.share(trm3, "terminal.viewer")
		c := land(t, w.h, mint(t, w.bob, w.bobID, w.m.ID, trm3, s.ID, ""))
		theirs, theirsJTI := w.opened(c.socket(), c.connectReq("auto"), false)
		sig := w.bob.Signal()
		w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm3, s.ID, ""), true)
		other := newTabKey(t).jkt
		w.h.Core.Hub.BeforeReplace(func(cid string) { w.h.Core.Hub.AsMadeUnderKey(cid, other) })
		perPerson(t, c.connectWith(theirs.CID, theirs.CID, true), "SECURE: naming an attempt under another key")
		w.kept(theirs.CID, theirsJTI)
	})

	t.Run("another share's", func(t *testing.T) {
		// The same resource under a share id that is not the attempt's: the
		// request is refused on its share, and replaces nothing first.
		w := sharingSetup(t, false, guestPlan)
		s := w.share(trm, "terminal.viewer")
		s2 := w.give(w.bob, trm2, "terminal.viewer")
		w.snap(item(s), item(s2))
		sig := w.bob.Signal()
		theirs, theirsJTI := w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), false)
		if r := connReq(w.bob, w.bobID, w.m.ID, trm, s2.ID, theirs.CID); r.Status == http.StatusCreated {
			t.Fatalf("SECURE: trm under the share of trm2: %d %s", r.Status, r.Body)
		}
		w.kept(theirs.CID, theirsJTI)
	})

	t.Run("the same resource id on another machine", func(t *testing.T) {
		w := sharingSetup(t, false, guestPlan)
		m2 := cptest.EnrollMachine(t, w.alice, w.h.NewEngine("192.0.2.11"))
		m2.Snapshot(t, m2.Connect(t, w.h), 1, cptest.Terminal(trm2))
		asig := w.alice.Signal()
		mine, mineJTI := w.opened(asig, connReq(w.alice, w.aliceID, w.m.ID, trm2, "", ""), false)
		if r := connReq(w.alice, w.aliceID, m2.ID, trm2, "", mine.CID); r.Status != http.StatusCreated {
			t.Fatalf("the owner's on the other machine: %d %s", r.Status, r.Body)
		}
		w.kept(mine.CID, mineJTI)
	})
}

// A replace while its machine has no routable session: the attempt stops
// counting at once, and its permit's revocation is queued and sent to the
// machine's next session, as every revocation is (hub.go, revokePermits).
func TestReplacesRevocationReachesTheNextSession(t *testing.T) {
	w := sharingSetup(t, false)
	// Created, not opened: an engine's end does not cut it (detach cuts
	// only the attempts a browser opened), so it is still held to replace.
	r := connReq(w.alice, w.aliceID, w.m.ID, trm2, "", "")
	if r.Status != http.StatusCreated {
		t.Fatalf("attempt: %d %s", r.Status, r.Body)
	}
	gave := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response")
	gaveJTI, _ := claims(t, gave.Permit)["jti"].(string)
	w.ctl.Close()
	for deadline := time.Now().Add(wait); w.h.Core.Hub.Routable(w.m.ID); {
		if time.Now().After(deadline) {
			t.Fatal("the machine's session is still routable")
		}
		time.Sleep(10 * time.Millisecond)
	}
	connReq(w.alice, w.aliceID, w.m.ID, trm2, "", gave.CID) // offline: decided as it may be
	if w.h.Core.Hub.HoldsConn(gave.CID) {
		t.Fatal("the replaced attempt is still held")
	}
	ctl := w.m.Connect(t, w.h)
	if _, permits := revocations(ctl, wait); !slices.Contains(permits, gaveJTI) {
		t.Fatalf("the next session's revocations %v do not name the replaced attempt's permit %s", permits, gaveJTI)
	}
}

// SECURE: the guest's cap of two holds under a flood of requests that each
// name replaces: at the cap with two connections that connected, naming
// either of them, a cid that is not his, or nothing of his, never gets a
// third; and a chain of attempts each replacing the one before leaves him
// holding no more than two, every replaced one gone.
func TestReplacesKeepsTheCap(t *testing.T) {
	guestPlan := cptest.WithPlans(plan(map[string]string{"guest_connections": "8"}))

	t.Run("at the cap", func(t *testing.T) {
		w := sharingSetup(t, false, guestPlan)
		s := w.share(trm, "terminal.viewer")
		sig := w.bob.Signal()
		c1, j1 := w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), true)
		c2, j2 := w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), true)
		for i, n := range []string{c1.CID, c2.CID, token.RandomID16(), c1.CID, c2.CID, c2.CID} {
			r := connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, n)
			if r.Status == http.StatusCreated {
				t.Fatalf("SECURE: request %d of the flood, naming %s, got a third connection", i, n)
			}
		}
		w.kept(c1.CID, j1)
		w.kept(c2.CID, j2)
	})

	t.Run("a chain", func(t *testing.T) {
		w := sharingSetup(t, false, guestPlan)
		s := w.share(trm, "terminal.viewer")
		sig := w.bob.Signal()
		w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), true)
		prev, prevJTI := w.opened(sig, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), false)
		var gone []string
		for range 4 {
			r := connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, prev.CID)
			if r.Status != http.StatusCreated {
				t.Fatalf("an attempt replacing the one before: %d %s", r.Status, r.Body)
			}
			w.revokedFirst(prevJTI)
			gone = append(gone, prev.CID)
			prev, prevJTI = w.opened(sig, r, false)
		}
		perPerson(t, connReq(w.bob, w.bobID, w.m.ID, trm, s.ID, ""), "SECURE: after the chain, a request naming nothing")
		for _, g := range gone {
			if w.h.Core.Hub.HoldsConn(g) {
				t.Fatalf("SECURE: replaced attempt %s still held", g)
			}
		}
	})
}
