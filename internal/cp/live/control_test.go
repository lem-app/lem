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
	"crypto/ed25519"
	"crypto/rand"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// enrolled is a signed-in owner and an enrolled machine, not connected.
func enrolled(t *testing.T, opts ...func(*cptest.Setup)) *world {
	t.Helper()
	opts = append([]func(*cptest.Setup){cptest.WithFastTiming}, opts...)
	h := cptest.New(t, opts...)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	return &world{h: h, b: b, m: cptest.EnrollMachine(t, b, h.NewEngine("192.0.2.20"))}
}

func challenge(t *testing.T, w *world) (*cptest.Socket, *wire.AuthChallenge) {
	s := w.h.DialControl(w.m.A.IP, true)
	return s, cptest.Expect[wire.AuthChallenge](t, s, wait)
}

// N-14: a replayed or stale challenge, an unknown machine, another key and
// a wrong key version are each 4001; a revoked machine with a valid
// signature is 4010.
func TestAuthenticationFailures(t *testing.T) {
	t.Run("replayed auth.response", func(t *testing.T) {
		w := enrolled(t)
		s1, ch1 := challenge(t, w)
		captured := w.m.AuthResponse(t, ch1, w.m.A.Priv)
		s1.Close()
		s2, _ := challenge(t, w)
		s2.Send(captured)
		if code := s2.CloseCode(wait); code != wire.CloseAuthFailed {
			t.Fatalf("close %d", code)
		}
	})
	t.Run("stale challenge", func(t *testing.T) {
		w := enrolled(t, func(s *cptest.Setup) {
			tm := cptest.FastTiming
			tm.Challenge = 300 * time.Millisecond
			s.Server.Timing = &tm
		})
		s, ch := challenge(t, w)
		time.Sleep(400 * time.Millisecond)
		s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
		if code := s.CloseCode(wait); code != wire.CloseAuthFailed {
			t.Fatalf("close %d", code)
		}
	})
	t.Run("unknown machine", func(t *testing.T) {
		w := enrolled(t)
		s, ch := challenge(t, w)
		m := *w.m
		m.ID = "m_01NOSUCHMACHINE0000000000"
		s.Send(m.AuthResponse(t, ch, w.m.A.Priv))
		if code := s.CloseCode(wait); code != wire.CloseAuthFailed {
			t.Fatalf("close %d", code)
		}
	})
	t.Run("another key", func(t *testing.T) {
		w := enrolled(t)
		s, ch := challenge(t, w)
		_, other, _ := ed25519.GenerateKey(rand.Reader)
		s.Send(w.m.AuthResponse(t, ch, other))
		if code := s.CloseCode(wait); code != wire.CloseAuthFailed {
			t.Fatalf("close %d", code)
		}
		if audits(t, w, audit.MachineAuthFailed) != 1 {
			t.Fatal("failure not audited")
		}
	})
	t.Run("wrong key version", func(t *testing.T) {
		w := enrolled(t)
		s, ch := challenge(t, w)
		m := *w.m
		m.KeyVersion = 2
		s.Send(m.AuthResponse(t, ch, w.m.A.Priv))
		if code := s.CloseCode(wait); code != wire.CloseAuthFailed {
			t.Fatalf("close %d", code)
		}
	})
	t.Run("revoked machine", func(t *testing.T) {
		w := enrolled(t)
		if _, err := w.h.Core.DB.SQL().Exec(`UPDATE machines SET status = 'revoked'`); err != nil {
			t.Fatal(err)
		}
		s, ch := challenge(t, w)
		s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
		if code := s.CloseCode(wait); code != wire.CloseRevoked {
			t.Fatalf("close %d", code)
		}
	})
	t.Run("a page cannot open the control channel", func(t *testing.T) {
		w := enrolled(t)
		_, resp, err := w.b.DialSignalPath("/v1/engine/control", http.Header{"Origin": {cptest.Origin}})
		if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
			t.Fatalf("control channel with an Origin: %v %v", err, resp)
		}
	})
}

// §7.2 continuity: a mismatch is accepted and alerted; an engine that
// persisted the token but whose ack was lost reconnects with it and raises
// nothing (the misfire test); a session that never acks is closed and was
// never routable.
func TestContinuity(t *testing.T) {
	w := enrolled(t)
	ctl := w.m.Connect(t, w.h)
	ctl.Close()
	eventually(t, "offline", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })

	// Persisted, ack lost: the new token is pending, then accepted.
	s, ch := challenge(t, w)
	s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
	ok := cptest.Expect[wire.AuthOK](t, s, wait)
	w.m.ContinuityToken = ok.ContinuityNext // persisted; the ack never leaves
	if code := s.CloseCode(wait); code != wire.CloseReauth {
		t.Fatalf("no ack: close %d", code)
	}
	if w.h.Core.Hub.Online(w.m.ID) {
		t.Fatal("a session without its ack became routable")
	}
	ctl = w.m.Connect(t, w.h)
	if n := audits(t, w, audit.MachineCloneAlert); n != 0 {
		t.Fatalf("misfire: %d clone alerts for a lost ack", n)
	}
	ctl.Close()
	eventually(t, "offline", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })

	// A clone acked meanwhile: the original returns with a superseded
	// token. Accepted, and alerted.
	stale := *w.m
	clone := w.m.Connect(t, w.h)
	clone.Close()
	eventually(t, "offline", func() bool { return !w.h.Core.Hub.Online(w.m.ID) })
	stale.Connect(t, w.h)
	if n := audits(t, w, audit.MachineCloneAlert); n != 1 {
		t.Fatalf("%d clone alerts", n)
	}
}

// §7.2: two live engines with one key, both answering pings, raise
// machine.duplicate_session and the older is closed 4009; a half-open old
// socket raises nothing.
func TestDuplicateSessions(t *testing.T) {
	t.Run("both alive", func(t *testing.T) {
		w := enrolled(t)
		first := w.m.Connect(t, w.h)
		w.m.Connect(t, w.h)
		if code := first.CloseCode(wait); code != wire.CloseSuperseded {
			t.Fatalf("older session close %d", code)
		}
		if n := audits(t, w, audit.MachineDuplicate); n != 1 {
			t.Fatalf("%d duplicate alerts", n)
		}
	})
	t.Run("half-open old socket", func(t *testing.T) {
		w := enrolled(t)
		// The first session completes the handshake, then stops reading:
		// it no longer answers pings.
		s := w.h.DialControl(w.m.A.IP, false)
		s.Resume()
		ch := cptest.Expect[wire.AuthChallenge](t, s, wait)
		s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
		ok := cptest.Expect[wire.AuthOK](t, s, wait)
		w.m.ContinuityToken = ok.ContinuityNext
		s.Send(&wire.ContinuityAck{Envelope: cptest.Env()})
		s.Send(w.m.Hello())
		cptest.Expect[wire.HelloAck](t, s, wait)
		s.Freeze()
		w.m.Connect(t, w.h)
		time.Sleep(2 * cptest.FastTiming.DuplicatePing)
		if n := audits(t, w, audit.MachineDuplicate); n != 0 {
			t.Fatalf("%d duplicate alerts for a dead socket", n)
		}
	})
}

// Oversized, unknown, wrong-version and out-of-place messages close the
// session with 4002 (ADR-0004 §9).
func TestProtocolViolations(t *testing.T) {
	cases := map[string]func(w *world, s *cptest.Socket){
		"oversized": func(w *world, s *cptest.Socket) {
			s.SendRaw([]byte(`{"v":1,"type":"heartbeat","id":"` + cptest.Env().ID + `","ts":1,"pad":"` + strings.Repeat("x", 300<<10) + `"}`))
		},
		"unknown type": func(w *world, s *cptest.Socket) {
			s.SendRaw([]byte(`{"v":1,"type":"connection.steal","id":"` + cptest.Env().ID + `"}`))
		},
		"other version": func(w *world, s *cptest.Socket) {
			s.SendRaw([]byte(`{"v":2,"type":"heartbeat","id":"` + cptest.Env().ID + `","ts":1}`))
		},
		"unknown member": func(w *world, s *cptest.Socket) {
			s.SendRaw([]byte(`{"v":1,"type":"heartbeat","id":"` + cptest.Env().ID + `","ts":1,"x":1}`))
		},
		"a CP→engine type": func(w *world, s *cptest.Socket) {
			s.Send(&wire.LeaseExtend{Envelope: cptest.Env(), CID: "AAAAAAAAAAAAAAAAAAAAAA"})
		},
		"hello again": func(w *world, s *cptest.Socket) { s.Send(w.m.Hello()) },
	}
	for name, send := range cases {
		t.Run(name, func(t *testing.T) {
			w := enrolled(t)
			s := w.m.Connect(t, w.h)
			send(w, s)
			if code := s.CloseCode(wait); code != wire.CloseProtocol {
				t.Fatalf("close %d", code)
			}
		})
	}
	t.Run("hello for another machine", func(t *testing.T) {
		w := enrolled(t)
		s, ch := challenge(t, w)
		s.Send(w.m.AuthResponse(t, ch, w.m.A.Priv))
		ok := cptest.Expect[wire.AuthOK](t, s, wait)
		w.m.ContinuityToken = ok.ContinuityNext
		s.Send(&wire.ContinuityAck{Envelope: cptest.Env()})
		hello := w.m.Hello()
		hello.MachineID = "m_01SOMEOTHERMACHINE0000000"
		s.Send(hello)
		if code := s.CloseCode(wait); code != wire.CloseProtocol {
			t.Fatalf("close %d", code)
		}
	})
}

// ADR-0001 defect 2 and review 1's "ten unanswered offers lock a listener
// out": unauthenticated sockets cannot evict, block or impersonate an
// enrolled machine's session.
func TestUnauthenticatedSocketsCannotEvict(t *testing.T) {
	w := enrolled(t)
	ctl := w.m.Connect(t, w.h)
	// Many sockets from another address that never answer, and one that
	// claims the machine with a bad signature.
	var idle []*cptest.Socket
	for i := 0; i < 12; i++ {
		idle = append(idle, w.h.DialControl("198.51.100.1", true))
	}
	s, ch := challenge(t, w)
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	s.Send(w.m.AuthResponse(t, ch, other))
	if code := s.CloseCode(wait); code != wire.CloseAuthFailed {
		t.Fatalf("impostor close %d", code)
	}
	if !w.h.Core.Hub.Online(w.m.ID) {
		t.Fatal("the enrolled session was evicted")
	}
	ctl.Send(&wire.Heartbeat{Envelope: cptest.Env(), TS: 1})
	if code := ctl.CloseCode(200 * time.Millisecond); code != 0 {
		t.Fatalf("the enrolled session was closed %d", code)
	}
	for _, s := range idle {
		s.Close()
	}
	// The retired upstream endpoints are not served at all.
	for _, p := range []string{"/ws/device/AAAAAAAAAAAAAAAAAAAAAA", "/ws/client/AAAAAAAAAAAAAAAAAAAAAA", "/ws/pair",
		"/status", "/install", "/setup/", "/firmware/x"} {
		if _, resp, err := w.b.DialSignalPath(p, http.Header{"Origin": {cptest.Origin}}); err == nil || (resp != nil && resp.StatusCode == http.StatusSwitchingProtocols) {
			t.Errorf("%s upgraded", p)
		}
		if r := w.h.Do(cptest.Request{Method: http.MethodGet, Path: p}); r.Status == http.StatusOK {
			t.Errorf("%s answered 200", p)
		}
	}
}

// The signaling socket is a cookie route: it needs the session and the
// exact Origin, and its own message caps.
func TestSignalingSocketRules(t *testing.T) {
	w := setup(t)
	for name, hdr := range map[string]http.Header{"no Origin": {}, "app origin": {"Origin": {cptest.AppOrigin}}} {
		if _, resp, err := w.b.DialSignal(hdr); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
			t.Errorf("%s: %v %v", name, err, resp)
		}
	}
	anon := w.h.NewBrowser()
	if _, resp, err := anon.DialSignal(http.Header{"Origin": {cptest.Origin}}); err == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("signed out: %v %v", err, resp)
	}
	sig := w.b.Signal()
	sig.SendRaw([]byte(`{"v":1,"type":"heartbeat","id":"` + cptest.Env().ID + `","ts":1,"pad":"` + strings.Repeat("x", 100<<10) + `"}`))
	if code := sig.CloseCode(wait); code != wire.SignalingProtocol {
		t.Fatalf("oversized signaling message: %d", code)
	}
	sig = w.b.Signal()
	sig.SendRaw([]byte(`{"v":1,"type":"connection.request","id":"` + cptest.Env().ID + `","cid":"AAAAAAAAAAAAAAAAAAAAAA","permit":"a.b.c","ice_servers":[]}`))
	if code := sig.CloseCode(wait); code != wire.SignalingProtocol {
		t.Fatalf("an engine message on signaling: %d", code)
	}
}
