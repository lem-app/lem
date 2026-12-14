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
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// establish connects and has the host report the connection established.
func establish(t *testing.T, w *world, sig *cptest.Socket) wire.ConnectionCreateResponse {
	t.Helper()
	cr, _ := connect(t, w, sig)
	w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cr.CID})
	cptest.Expect[wire.ConnectionEstablished](t, sig, wait)
	return cr
}

// jti is a permit's ID.
func jti(t *testing.T, permit string) string {
	t.Helper()
	parts := strings.Split(permit, ".")
	payload, err := protocol.DecodeBase64URL(parts[1])
	if err != nil {
		t.Fatal(err)
	}
	var claims struct {
		JTI string `json:"jti"`
	}
	if err := json.Unmarshal(payload, &claims); err != nil || claims.JTI == "" {
		t.Fatalf("permit claims %s: %v", payload, err)
	}
	return claims.JTI
}

// extends counts lease.extend for cid on s within d, discarding the rest.
func extends(s *cptest.Socket, cid string, d time.Duration) int {
	n := 0
	deadline := time.Now().Add(d)
	for left := time.Until(deadline); left > 0; left = time.Until(deadline) {
		if le, ok := s.Recv(left).(*wire.LeaseExtend); ok && le.CID == cid {
			n++
		}
	}
	return n
}

// revokes waits for a policy.revoke naming id on s.
func revokes(t *testing.T, s *cptest.Socket, id string) {
	t.Helper()
	deadline := time.Now().Add(wait)
	for left := time.Until(deadline); left > 0; left = time.Until(deadline) {
		if pr, ok := s.Recv(left).(*wire.PolicyRevoke); ok {
			for _, p := range pr.PermitIDs {
				if p == id {
					return
				}
			}
		}
	}
	t.Fatalf("no policy.revoke for %s", id)
}

func timing(f func(*live.Timing)) func(*cptest.Setup) {
	return func(s *cptest.Setup) {
		tm := cptest.FastTiming
		f(&tm)
		s.Server.Timing = &tm
	}
}

// The host keeps its connections across control sessions, so the CP
// keeps extending them after a reconnect, and the browser hears nothing.
func TestEngineReconnectKeepsConnections(t *testing.T) {
	parallel(t)
	check := func(t *testing.T, w *world, sig *cptest.Socket, cid string) {
		eventually(t, "offline", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })
		ctl := w.m.Connect(t, w.h)
		// Extended at once, then every period, past a whole lease.
		if n := extends(ctl, cid, 3*cptest.FastTiming.Lease/2); n < 5 {
			t.Fatalf("%d lease.extend after the reconnect", n)
		}
		sig.Quiet(100 * time.Millisecond) // and the browser was told nothing
	}
	t.Run("a network blip", func(t *testing.T) {
		w := setup(t)
		sig := w.b.Signal()
		cr := establish(t, w, sig)
		w.ctl.Close()
		check(t, w, sig, cr.CID)
	})
	t.Run("the 24 h re-authentication", func(t *testing.T) {
		w := setup(t, timing(func(tm *live.Timing) { tm.SessionMax = 1500 * time.Millisecond }))
		sig := w.b.Signal()
		cr := establish(t, w, sig)
		if code := w.ctl.CloseCode(3 * time.Second); code != wire.CloseReauth {
			t.Fatalf("session limit close %d", code)
		}
		check(t, w, sig, cr.CID)
	})
	t.Run("extended at once", func(t *testing.T) {
		// The gap may have used most of a lease: the new session does not
		// wait for the next period.
		w := setup(t, timing(func(tm *live.Timing) { tm.LeaseExtend, tm.Lease = 5*time.Second, 10*time.Second }))
		sig := w.b.Signal()
		cr := establish(t, w, sig)
		w.ctl.Close()
		eventually(t, "offline", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })
		if n := extends(w.m.Connect(t, w.h), cr.CID, time.Second); n != 1 {
			t.Fatalf("%d lease.extend right after hello_ack", n)
		}
	})
}

// A revocation decided while the engine is reconnecting reaches it
// right after its next hello_ack.
func TestRevocationDuringReconnectReachesTheEngine(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	cr := establish(t, w, sig)
	w.ctl.Close()
	eventually(t, "offline", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })
	if r := w.b.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout %d", r.Status)
	}
	ctl := w.m.Connect(t, w.h)
	revokes(t, ctl, jti(t, cr.Permit))
	if n := extends(ctl, cr.CID, 3*cptest.FastTiming.LeaseExtend); n != 0 {
		t.Fatalf("a revoked connection was extended %d times", n)
	}
}

// When no session comes back, the browser is told once the lease has
// lapsed (the host has ended the connection by then), not before.
func TestLeaseLapseIsTheFailure(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	establish(t, w, sig)
	start := time.Now()
	w.ctl.Close()
	c := cptest.Expect[wire.ConnectionClosed](t, sig, cptest.FastTiming.Lease+time.Second)
	if c.Reason != "lease" || time.Since(start) < cptest.FastTiming.Lease*8/10 {
		t.Fatalf("connection.closed %+v after %s", c, time.Since(start))
	}
}

// A connection still in its handshake cannot finish without the
// signaling path: its browser gets connection.error, and the permit is
// revoked on the host when the machine is back.
func TestDisconnectEndsHandshakes(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	cr, _ := connect(t, w, sig)
	w.ctl.Close()
	if e := cptest.Expect[wire.BrowserConnectionError](t, sig, wait); e.CID != cr.CID {
		t.Fatalf("error %+v", e)
	}
	ctl := w.m.Connect(t, w.h)
	revokes(t, ctl, jti(t, cr.Permit))
}

// A session that authenticates and never acks does not evict the live
// one, which keeps routing.
func TestUnackedSessionDoesNotEvict(t *testing.T) {
	parallel(t)
	w := setup(t)
	s, ch := challenge(t, w)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	cptest.Expect[wire.AuthOK](t, s, wait)
	if code := s.CloseCode(wait); code != wire.CloseReauth {
		t.Fatalf("unacked session close %d", code)
	}
	if code := w.ctl.CloseCode(200 * time.Millisecond); code != 0 {
		t.Fatalf("the live session was closed %d", code)
	}
	connect(t, w, w.b.Signal())
}

// pinger pings s every 100 ms until the test ends.
func pinger(t *testing.T, s *cptest.Socket) {
	done := make(chan struct{})
	t.Cleanup(func() { close(done) })
	go func() {
		tk := time.NewTicker(100 * time.Millisecond)
		defer tk.Stop()
		for {
			select {
			case <-done:
				return
			case <-tk.C:
				s.Ping()
			}
		}
	}()
}

// Pings do not extend any wait of the handshake, and the whole
// handshake has its own bound.
func TestPingsDoNotHoldTheHandshakeOpen(t *testing.T) {
	parallel(t)
	ft := cptest.FastTiming
	closes := func(t *testing.T, s *cptest.Socket, within time.Duration, want int) {
		t.Helper()
		start := time.Now()
		code := s.CloseCode(within + 2*time.Second)
		if took := time.Since(start); code != want || took > within+500*time.Millisecond {
			t.Fatalf("close %d after %s, want %d within %s", code, took, want, within)
		}
	}
	t.Run("auth.challenge", func(t *testing.T) {
		w := enrolled(t)
		s, _ := challenge(t, w)
		pinger(t, s)
		closes(t, s, ft.Challenge, wire.CloseAuthFailed)
	})
	t.Run("continuity.ack", func(t *testing.T) {
		w := enrolled(t)
		s, ch := challenge(t, w)
		s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
		cptest.Expect[wire.AuthOK](t, s, wait)
		pinger(t, s)
		closes(t, s, ft.AckDeadline, wire.CloseReauth)
	})
	t.Run("hello", func(t *testing.T) {
		w := enrolled(t)
		s, ch := challenge(t, w)
		s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
		cptest.Expect[wire.AuthOK](t, s, wait)
		s.Send(&wire.ContinuityAck{Envelope: cptest.Env()})
		pinger(t, s)
		closes(t, s, ft.Hello, wire.CloseProtocol)
	})
	t.Run("the whole handshake", func(t *testing.T) {
		w := enrolled(t, timing(func(tm *live.Timing) { tm.Challenge, tm.AuthTotal = 10*time.Second, 500*time.Millisecond }))
		s, _ := challenge(t, w)
		pinger(t, s)
		closes(t, s, 500*time.Millisecond, wire.CloseAuthFailed)
	})
}

// Handshakes are limited per /48 as well as per /64, and in all.
func TestHandshakeLimits(t *testing.T) {
	parallel(t)
	t.Run("per /48", func(t *testing.T) {
		w := enrolled(t)
		for i := 0; i < live.AuthsPerWidePerMin; i++ {
			s, _, err := w.h.TryControl(fmt.Sprintf("2001:db8:1:%x::1", i))
			if err != nil {
				t.Fatalf("handshake %d: %v", i+1, err)
			}
			defer s.Close()
		}
		_, resp, err := w.h.TryControl("2001:db8:1:ffff::1")
		if err == nil || resp == nil || resp.StatusCode != http.StatusTooManyRequests {
			t.Fatalf("over the /48 limit: %v %v", err, resp)
		}
		if s, _, err := w.h.TryControl("2001:db8:2::1"); err != nil {
			t.Fatalf("another /48: %v", err)
		} else {
			s.Close()
		}
	})
	t.Run("in all", func(t *testing.T) {
		w := enrolled(t, timing(func(tm *live.Timing) { tm.Challenge, tm.AuthTotal = 20*time.Second, 30*time.Second }))
		var open []*cptest.Socket
		for i := 0; i < live.MaxHandshakes; i++ {
			s, _, err := w.h.TryControl(fmt.Sprintf("2001:db8:%x::1", i))
			if err != nil {
				t.Fatalf("handshake %d: %v", i+1, err)
			}
			open = append(open, s)
		}
		_, resp, err := w.h.TryControl("2001:db8:ffff::1")
		if err == nil || resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("over the global limit: %v %v", err, resp)
		}
		for _, s := range open {
			s.Close()
		}
		// Sockets that end free their places.
		eventually(t, "a free place", func() bool {
			s, _, err := w.h.TryControl("2001:db8:fffe::1")
			if err == nil {
				s.Close()
			}
			return err == nil
		})
	})
}

// An operation's results go to the session that asked
// and to no other, not even another session of the same user; a result
// naming another key goes nowhere; the route lasts until a final state.
func TestOperationResultsReachOnlyTheRequester(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	again := w.h.NewBrowser()
	again.Login("idp", cptest.Alice.Subject)
	asig := again.Signal()
	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bsig := bob.Signal()

	doc := []byte(`{"key":"op-1","kind":"terminal.create","target":{"kind":"machine","id":"` + w.m.ID + `"},"args":{"label":"build","cols":80,"rows":24}}`)
	if r := w.b.Do(http.MethodPost, "/v1/operations", map[string]string{"machine_id": w.m.ID, "request": protocol.EncodeBase64URL(doc)}); r.Status != http.StatusAccepted {
		t.Fatalf("operations: %d %s", r.Status, r.Body)
	}
	req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
	result := func(key, state string) {
		w.ctl.Send(&wire.OperationResult{Envelope: cptest.Env(), RequestID: req.ID, Key: key,
			OpID: "op_01JDX5Q0Z8K3M4N5P6R7S8T9A0", State: state})
	}
	result("op-other", "running")
	sig.Quiet(200 * time.Millisecond)
	result("op-1", "running")
	cptest.Expect[wire.BrowserOperationResult](t, sig, wait)
	asig.Quiet(200 * time.Millisecond)
	bsig.Quiet(10 * time.Millisecond)
	// Long after any fixed retention would have run out, the final state
	// still arrives; after it, nothing does.
	time.Sleep(4 * cptest.FastTiming.Lease)
	result("op-1", "succeeded")
	if r := cptest.Expect[wire.BrowserOperationResult](t, sig, wait); r.State != "succeeded" {
		t.Fatalf("result %+v", r)
	}
	result("op-1", "failed")
	sig.Quiet(200 * time.Millisecond)
}

// Until continuity.ack every engine message is dropped; none of
// them counts as the ack.
func TestMessagesBeforeTheAckAreDropped(t *testing.T) {
	parallel(t)
	w := enrolled(t)
	s, ch := challenge(t, w)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	cptest.Expect[wire.AuthOK](t, s, wait)
	s.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.m.StateID, Seq: 1, Resources: []wire.InventoryItem{}})
	s.Send(w.m.Hello())
	if code := s.CloseCode(wait); code != wire.CloseReauth {
		t.Fatalf("close %d", code)
	}
	for v := s.Recv(10 * time.Millisecond); v != nil; v = s.Recv(10 * time.Millisecond) {
		switch v.(type) {
		case *wire.HelloAck, *wire.InventoryAck:
			t.Fatalf("answered %T before the ack", v)
		}
	}
}

// The lease check runs on its own, not only on sign-out: a
// change the CP was not told about stops extension and revokes.
func TestLeasesAreRechecked(t *testing.T) {
	parallel(t)
	for name, stmt := range map[string]string{
		"user disabled":      `UPDATE users SET status = 'disabled'`,
		"no longer an owner": `DELETE FROM memberships`,
		"machine revoked":    `UPDATE machines SET status = 'revoked'`,
	} {
		t.Run(name, func(t *testing.T) {
			w := setup(t)
			sig := w.b.Signal()
			cr := establish(t, w, sig)
			if _, err := w.h.Core.DB.SQL().Exec(stmt); err != nil {
				t.Fatal(err)
			}
			revokes(t, w.ctl, jti(t, cr.Permit))
			if c := cptest.Expect[wire.ConnectionClosed](t, sig, wait); c.Reason != "revoked" {
				t.Fatalf("closed %+v", c)
			}
		})
	}
}

// A cid not opened within the handshake deadline is gone.
func TestUnopenedConnectionExpires(t *testing.T) {
	parallel(t)
	w := setup(t, timing(func(tm *live.Timing) { tm.Handshake = 300 * time.Millisecond }))
	cr := cptest.Body[wire.ConnectionCreateResponse](t, w.b.Connections(w.m.ID, trm, "auto"), "connection.create.response")
	sig := w.b.Signal()
	time.Sleep(700 * time.Millisecond)
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	if e := cptest.Expect[wire.BrowserConnectionError](t, sig, wait); e.CID != cr.CID {
		t.Fatalf("error %+v", e)
	}
	w.ctl.Quiet(200 * time.Millisecond)
}

// An engine over the message rate is closed with 4002.
func TestEngineMessageRate(t *testing.T) {
	parallel(t)
	w := setup(t)
	for i := 0; i <= live.MessagesPerMinute; i++ {
		w.ctl.Send(&wire.Heartbeat{Envelope: cptest.Env(), TS: 1})
	}
	if code := w.ctl.CloseCode(wait); code != wire.CloseProtocol {
		t.Fatalf("close %d", code)
	}
}

// At most 8 signaling sockets per session; another session is
// not affected.
func TestSocketsPerSession(t *testing.T) {
	parallel(t)
	w := setup(t)
	for i := 0; i < live.SocketsPerSession; i++ {
		w.b.Signal()
	}
	_, resp, err := w.b.DialSignal(http.Header{"Origin": {cptest.Origin}})
	if err == nil || resp == nil || resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("socket %d: %v %v", live.SocketsPerSession+1, err, resp)
	}
	again := w.h.NewBrowser()
	again.Login("idp", cptest.Alice.Subject)
	again.Signal()
}

// One offer and one answer per connection are relayed.
func TestOneOfferOneAnswer(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	cr, _ := connect(t, w, sig)
	for i := 0; i < 2; i++ {
		w.ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cr.CID, SDP: "v=0\r\n", HP: protocol.EncodeBase64URL(make([]byte, 64))})
	}
	cptest.Expect[wire.ConnectionOffer](t, sig, wait)
	sig.Quiet(200 * time.Millisecond)
	for i := 0; i < 2; i++ {
		sig.Send(&wire.ConnectionAnswer{Envelope: cptest.Env(), CID: cr.CID, SDP: "v=0\r\n"})
	}
	cptest.Expect[wire.ConnectionAnswer](t, w.ctl, wait)
	w.ctl.Quiet(200 * time.Millisecond)
}

// The inventory has no member for what a terminal shows: an engine that
// sends a terminal's title or screen text with an item ends its session,
// and the text is stored nowhere.
func TestInventoryCarriesNoTerminalTitleOrText(t *testing.T) {
	parallel(t)
	for _, member := range []string{"title", "text"} {
		t.Run(member, func(t *testing.T) {
			w := setup(t)
			b, err := wire.Encode(wire.ChanControl, &wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.m.StateID, Seq: 2,
				Resources: []wire.InventoryItem{cptest.Terminal(trm)}})
			if err != nil {
				t.Fatal(err)
			}
			const marker = "lem-screen-marker"
			w.ctl.SendRaw(bytes.Replace(b, []byte(`"label":"shell"`), []byte(`"label":"shell","`+member+`":"`+marker+`"`), 1))
			if code := w.ctl.CloseCode(wait); code != wire.CloseProtocol {
				t.Fatalf("an inventory item with a %s: close %d, want %d", member, code, wire.CloseProtocol)
			}
			if where := w.h.StoredWhere(marker); len(where) != 0 {
				t.Fatalf("a terminal's %s is stored in %v, want nowhere", member, where)
			}
		})
	}
}

// Text the engine supplies is format-checked on intake; a label or an
// error message with a bidi or control character is a protocol error.
func TestEngineTextIsChecked(t *testing.T) {
	parallel(t)
	t.Run("inventory label", func(t *testing.T) {
		w := setup(t)
		b, err := wire.Encode(wire.ChanControl, &wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.m.StateID, Seq: 2,
			Resources: []wire.InventoryItem{cptest.Terminal(trm)}})
		if err != nil {
			t.Fatal(err)
		}
		w.ctl.SendRaw(bytes.Replace(b, []byte(`"shell"`), []byte(`"sh‮ell"`), 1))
		if code := w.ctl.CloseCode(wait); code != wire.CloseProtocol {
			t.Fatalf("close %d", code)
		}
	})
	t.Run("operation error message", func(t *testing.T) {
		w := setup(t)
		b, err := wire.Encode(wire.ChanControl, &wire.OperationResult{Envelope: cptest.Env(), RequestID: cptest.Env().ID,
			State: "failed", Error: &wire.OpError{Code: "internal", Message: "boom", Retryable: false}})
		if err != nil {
			t.Fatal(err)
		}
		w.ctl.SendRaw(bytes.Replace(b, []byte(`"boom"`), []byte(`"bo\u0007om"`), 1))
		if code := w.ctl.CloseCode(wait); code != wire.CloseProtocol {
			t.Fatalf("close %d", code)
		}
	})
}
