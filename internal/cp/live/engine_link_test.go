// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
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

// hears is false once the socket is closed with no T on it.
func hears[T any](s *cptest.Socket) bool {
	for v := s.RecvOrClose(); v != nil; v = s.RecvOrClose() {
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
			w.answers(sig, cid)
			w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
			if !hears[wire.ConnectionEstablished](sig) {
				t.Fatalf("the restart was never established; the machine's session: %d", w.ctl.CloseCode(0))
			}
		}
		w.linked("six restarts of a connection")
	}
}

// The messages of one round are still unread when the next begins.
func TestARestartKeepsWhatTheLastRoundWasOwed(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	var cids []string
	for _, r := range []string{trm, trm2, trm3} {
		for range 5 {
			cr, _ := w.opened(sig, w.alice.Connections(w.m.ID, r, "auto"), true)
			cids = append(cids, cr.CID)
		}
	}
	for range 2 {
		for _, cid := range cids {
			w.h.Core.Hub.RestartedAgo(cid, time.Minute)
			askRestart(sig, cid)
			w.restarted(sig, cid)
		}
	}
	for _, cid := range cids {
		gathers(w.ctl, cid)
		gathers(w.ctl, cid)
	}
	w.linked("fifteen connections restarted twice")
}

func TestRestartsOfAMachineAreLimited(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	s := w.share(trm, "terminal.viewer")
	w.snap(item(s))
	alices, bobs := w.alice.Signal(), w.bob.Signal()
	own, _ := w.own(alices, "auto")
	guests := w.guest(bobs, s).CID
	restart := func(sig *cptest.Socket, cid string) {
		t.Helper()
		w.h.Core.Hub.RestartedAgo(cid, time.Minute)
		askRestart(sig, cid)
		w.restarted(sig, cid)
		w.answers(sig, cid)
		w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
		cptest.Expect[wire.ConnectionEstablished](t, sig, wait)
	}
	restart(bobs, guests)
	// Sixty-four connections, six times each, less the one above.
	if n := w.h.Core.Hub.SpendRestarts(w.m.ID, turn.Shared); n != 383 {
		t.Errorf("the guests had %d restarts left, want 383", n)
	}
	w.h.Core.Hub.RestartedAgo(guests, time.Minute)
	askRestart(bobs, guests)
	w.refusedRestart(bobs, guests, "a guest's restart past the guests' limit")
	restart(alices, own)
	if n := w.h.Core.Hub.SpendRestarts(w.m.ID, turn.Own); n != 383 {
		t.Errorf("the owner had %d restarts left, want 383", n)
	}
	w.h.Core.Hub.RestartedAgo(own, time.Minute)
	askRestart(alices, own)
	w.refusedRestart(alices, own, "the owner's restart past the limit")
}

// padded is msg as an engine may send it, with spaces up to size.
func padded(t *testing.T, w *sworld, msg any, size int) []byte {
	b, err := wire.EncodeV(wire.ChanControl, w.m.Negotiated, msg)
	if err != nil {
		t.Fatal(err)
	}
	return append(append([]byte("{"), strings.Repeat(" ", size-len(b))...), b[1:]...)
}

// Whatever it names, an engine past what it was asked for and its limit is cut off.
func TestAnEngineThatFloodsIsCutOff(t *testing.T) {
	for what, flood := range map[string]struct {
		free int
		msg  func(cid string, i int) any
		size int
	}{
		"candidates of a connection it has": {free: live.MaxICEPerCID, msg: func(cid string, _ int) any {
			return &wire.ConnectionICE{Envelope: cptest.Env(), CID: cid}
		}},
		"offers for a connection it has": {free: 1, msg: func(cid string, _ int) any {
			return &wire.ConnectionOffer{Envelope: cptest.Env(), CID: cid, SDP: "v=0\r\n", HP: offerHP}
		}},
		"candidates heavier than any": {size: wire.SignalBytes + 1, msg: func(cid string, _ int) any {
			return &wire.ConnectionICE{Envelope: cptest.Env(), CID: cid}
		}},
		"the word that a connection is disconnected": {msg: func(cid string, _ int) any {
			return &wire.ConnectionDisconnected{Envelope: cptest.Env(), CID: cid}
		}},
		"connections it was never asked for": {msg: func(_ string, i int) any {
			return &wire.ConnectionICE{Envelope: cptest.Env(), CID: fmt.Sprintf("%021dA", i)}
		}},
		"no connection": {msg: func(string, int) any {
			return &wire.Heartbeat{Envelope: cptest.Env(), TS: 1}
		}},
	} {
		t.Run(what, func(t *testing.T) {
			parallel(t)
			w := sharingSetup(t, false)
			cr, _ := w.opened(w.alice.Signal(), w.alice.Connections(w.m.ID, trm, "auto"), false)
			send := func(n int) {
				for i := range n {
					if msg := flood.msg(cr.CID, i); flood.size > 0 {
						w.ctl.SendRaw(padded(t, w, msg, flood.size))
					} else {
						w.ctl.Send(msg)
					}
				}
			}
			// 1,200 less the snapshots before and after.
			send(flood.free + 1198)
			w.linked("a flood within its limit")
			send(1)
			if code := w.ctl.CloseCode(wait); code != wire.CloseProtocol {
				t.Fatalf("close %d, want %d", code, wire.CloseProtocol)
			}
		})
	}
}

// One round's messages for the connection c, its end as given.
func roundOf(end any) []any {
	all := []any{&wire.ConnectionOffer{CID: "c"}}
	for range live.MaxICEPerCID {
		all = append(all, &wire.ConnectionICE{CID: "c"})
	}
	return append(all, &wire.ConnectionEstablished{CID: "c"}, end)
}

func TestARoundIsAllOfOneConnectionAndNoMore(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	for _, end := range []any{&wire.ConnectionClosed{CID: "c"}, &wire.EngineConnectionError{CID: "c"}} {
		r := live.NewRounds()
		r.Begin("c", now)
		for i, msg := range roundOf(end) {
			if r.TakeOf(msg, wire.SignalBytes+1, now) {
				t.Errorf("%T over the weight was the round's", msg)
			}
			if !r.Take(msg, now) {
				t.Fatalf("message %d, %T, was not the round's", i+1, msg)
			}
		}
		for _, msg := range roundOf(end) {
			if r.Take(msg, now) {
				t.Fatalf("one more %T was the round's", msg)
			}
		}
	}
}

func TestAMachinesRestartsAreForgottenWithTheirTime(t *testing.T) {
	parallel(t)
	h := cptest.New(t).Core.Hub
	h.RestartOf("m_before", live.ReconnectWindow+time.Second)
	h.RestartOf("m_now", 0)
	h.Sweep()
	if n := h.RestartingMachines(); n != 1 {
		t.Errorf("%d machines' restarts are kept, want the one within its window", n)
	}
}

func TestARoundEndsWithItsTime(t *testing.T) {
	const kept = 60 * time.Second // the most an engine may send in a minute follows from it
	r, start := live.NewRounds(), time.Unix(1_800_000_000, 0)
	end := &wire.EngineConnectionError{CID: "c"}
	r.Begin("c", start)
	// An engine that gives up at the deadline says so later than that.
	if !r.Take(end, start.Add(protocol.HandshakeDeadline+20*time.Second)) {
		t.Error("the end of a handshake that ran out was not the round's")
	}
	again := start.Add(30 * time.Second)
	r.Begin("c", again)
	// These are the first round's, which ends sooner.
	for range live.MaxICEPerCID {
		r.Take(&wire.ConnectionICE{CID: "c"}, again)
	}
	n := 0
	for r.Take(&wire.ConnectionICE{CID: "c"}, start.Add(kept)) {
		n++
	}
	if n != live.MaxICEPerCID {
		t.Errorf("%d candidates once the first round's time was over, want the second's %d", n, live.MaxICEPerCID)
	}
	if r.Take(end, again.Add(kept)) {
		t.Error("an end after the last round's time was the round's")
	}
	for i := range 1000 {
		r.Begin(fmt.Sprint(i), start.Add(time.Duration(i)*time.Second))
	}
	if n, most := r.Len(), int(kept/time.Second); n != most {
		t.Errorf("%d rounds kept of one a second, want the last %d", n, most)
	}
}
