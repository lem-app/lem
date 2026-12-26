// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// gathers sends what an engine on a machine with many addresses does for one connection, its end not
// included.
func gathers(ctl *cptest.Socket, cid string) {
	ctl.Send(&wire.ConnectionOffer{Envelope: cptest.Env(), CID: cid, SDP: "v=0\r\n", HP: offerHP})
	for range live.MaxICEPerCID - 1 {
		ctl.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cid, Candidate: "candidate:1 1 udp 1 192.0.2.10 5000 typ host"})
	}
	ctl.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cid})
}

func refused(ctl *cptest.Socket, cid string) {
	ctl.Send(&wire.EngineConnectionError{Envelope: cptest.Env(), CID: cid, Code: "rejected", Reason: "lease"})
}

func hears[T any](s *cptest.Socket) bool {
	for v := s.Recv(wait); v != nil; v = s.Recv(wait) {
		if _, ok := v.(*T); ok {
			return true
		}
	}
	return false
}

// linked fails unless the machine's session has taken everything sent on it so far, and serves on.
func (w *sworld) linked(after string, grants ...wire.ShareItem) {
	w.t.Helper()
	w.seq++
	w.ctl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.m.StateID, Seq: w.seq,
		Resources: []wire.InventoryItem{cptest.Terminal(trm), cptest.Terminal(trm2), cptest.Terminal(trm3)},
		Grants:    append([]wire.ShareItem{}, grants...), AttachedBy: []wire.Attachment{}})
	if hears[wire.InventoryAck](w.ctl) {
		return
	}
	w.t.Fatalf("after %s the machine's session is closed: %d", after, w.ctl.CloseCode(time.Second))
}

// Two people who may only look at the terminals open and drop connections within their limits.
func TestGuestsCannotCutTheMachinesSession(t *testing.T) {
	for how, drop := range map[string]func(w *sworld, sig *cptest.Socket, cid string){
		"the engine ends each": func(w *sworld, sig *cptest.Socket, cid string) {
			gathers(w.ctl, cid)
			refused(w.ctl, cid)
			if !hears[wire.BrowserConnectionError](sig) {
				w.t.Fatalf("the guest never heard that %s ended; the machine's session: %d", cid, w.ctl.CloseCode(0))
			}
		},
		"the guest leaves before the engine answers": func(w *sworld, sig *cptest.Socket, cid string) {
			sig.Close()
			if !hears[wire.PolicyRevoke](w.ctl) {
				w.t.Fatalf("the engine never heard that the guest of %s left; the machine's session: %d", cid, w.ctl.CloseCode(0))
			}
			gathers(w.ctl, cid)
			refused(w.ctl, cid)
		},
	} {
		t.Run(how, func(t *testing.T) {
			parallel(t)
			w := sharingSetup(t, false)
			carol, _ := w.login("idp", cptest.Carol.Subject)
			guests := []*cptest.Browser{w.bob, carol}
			shares := map[*cptest.Browser][]wire.ShareView{}
			var grants []wire.ShareItem
			for _, b := range guests {
				for _, r := range []string{trm, trm2, trm3} {
					s := w.give(b, r, "terminal.viewer")
					shares[b], grants = append(shares[b], s), append(grants, item(s))
				}
			}
			w.snap(grants...)
			for n := range 9 {
				for _, b := range guests {
					for _, s := range shares[b] {
						sig := b.Signal()
						cr, _ := w.opened(sig, b.GuestConnection(s.ID, w.m.ID, s.Resource, "auto"), false)
						drop(w, sig, cr.CID)
						sig.Close()
					}
				}
				w.linked(fmt.Sprintf("%d of the guests' connections", 6*(n+1)), grants...)
			}
			w.opened(w.alice.Signal(), w.alice.Connections(w.m.ID, trm, "auto"), true)
		})
	}
}

func TestTheOwnersOwnConnectionsDoNotCutTheSession(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	for n := range 10 {
		for _, r := range []string{trm, trm2, trm3} {
			sig := w.alice.Signal()
			cr, _ := w.opened(sig, w.alice.Connections(w.m.ID, r, "auto"), true)
			gathers(w.ctl, cr.CID)
			w.ctl.Send(&wire.ConnectionClosed{Envelope: cptest.Env(), CID: cr.CID, Reason: "peer"})
			if !hears[wire.ConnectionClosed](sig) {
				t.Fatalf("the owner never heard that %s ended; the machine's session: %d", cr.CID, w.ctl.CloseCode(0))
			}
			sig.Close()
		}
		w.linked(fmt.Sprintf("%d connections in the minute", 3*(n+1)))
	}
}

func TestRestartsDoNotCutTheSession(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	for range 3 {
		cid, _ := w.own(sig, "auto")
		for range live.RestartsPerConn {
			w.h.Core.Hub.RestartedAgo(cid, time.Minute)
			askRestart(sig, cid)
			w.restarted(sig, cid)
			gathers(w.ctl, cid)
			w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
			if !hears[wire.ConnectionEstablished](sig) {
				t.Fatalf("the restart was never established; the machine's session: %d", w.ctl.CloseCode(0))
			}
		}
		w.linked("six restarts of a connection")
	}
}

// Whatever it names, an engine past what it was asked for and its limit is cut off.
func TestAnEngineThatFloodsIsCutOff(t *testing.T) {
	candidate := func(cid string) *wire.ConnectionICE {
		return &wire.ConnectionICE{Envelope: cptest.Env(), CID: cid}
	}
	for what, flood := range map[string]func(w *sworld, cid string) (n int, msg func(i int) any){
		"a connection it has": func(_ *sworld, cid string) (int, func(int) any) {
			return live.SignalsPerRound, func(int) any { return candidate(cid) }
		},
		"a connection that ended": func(w *sworld, cid string) (int, func(int) any) {
			w.h.Core.Hub.Forget(cid)
			return live.SignalsPerRound, func(int) any { return candidate(cid) }
		},
		"connections it was never asked for": func(*sworld, string) (int, func(int) any) {
			return 0, func(i int) any { return candidate(fmt.Sprintf("%021dA", i)) }
		},
		"no connection": func(*sworld, string) (int, func(int) any) {
			return 0, func(int) any { return &wire.Heartbeat{Envelope: cptest.Env(), TS: 1} }
		},
	} {
		t.Run(what, func(t *testing.T) {
			parallel(t)
			w := sharingSetup(t, false)
			cr, _ := w.opened(w.alice.Signal(), w.alice.Connections(w.m.ID, trm, "auto"), false)
			n, msg := flood(w, cr.CID)
			for i := range n + live.MessagesPerMinute + 1 {
				w.ctl.Send(msg(i))
			}
			if code := w.ctl.CloseCode(wait); code != wire.CloseProtocol {
				t.Fatalf("close %d, want %d", code, wire.CloseProtocol)
			}
		})
	}
}

func TestARoundIsAllOfOneConnectionAndNoMore(t *testing.T) {
	r, now := live.NewRounds(), time.Unix(1_800_000_000, 0)
	for _, last := range []any{&wire.ConnectionClosed{CID: "c"}, &wire.EngineConnectionError{CID: "c"}} {
		r.Begin("c", now)
		all := []any{&wire.ConnectionOffer{CID: "c"}}
		for range live.MaxICEPerCID {
			all = append(all, &wire.ConnectionICE{CID: "c"})
		}
		for i, msg := range append(all, &wire.ConnectionEstablished{CID: "c"}, last) {
			if !r.Take(msg, now) {
				t.Fatalf("message %d, %T, was not the round's", i+1, msg)
			}
		}
		if r.Take(last, now) {
			t.Error("a message past them was the round's")
		}
	}
}

func TestARoundEndsWithItsTime(t *testing.T) {
	r, start := live.NewRounds(), time.Unix(1_800_000_000, 0)
	r.Begin("old", start)
	if !r.Take(&wire.ConnectionICE{CID: "old"}, start.Add(live.RoundKept-1)) {
		t.Error("a candidate within the round was not the round's")
	}
	if r.Take(&wire.ConnectionICE{CID: "old"}, start.Add(live.RoundKept)) {
		t.Error("a candidate after the round was the round's")
	}
	for i := range 1000 {
		r.Begin(fmt.Sprint(i), start.Add(time.Duration(i)*time.Second))
	}
	if n, most := r.Len(), int(live.RoundKept/time.Second); n != most {
		t.Errorf("%d rounds kept of one a second, want the last %d", n, most)
	}
}
