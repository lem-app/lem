// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"io"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const megabit = 1e6 / 8

// slowLink connects the machine again, over a link that carries rate bytes a second to it.
func (w *sworld) slowLink(rate int) (stop *atomic.Bool) {
	w.t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		w.t.Fatal(err)
	}
	real := w.h.CP.URL
	stop = new(atomic.Bool)
	w.t.Cleanup(func() { stop.Store(false) })
	go func() {
		defer ln.Close()
		down, err := ln.Accept()
		if err != nil {
			return
		}
		defer down.Close()
		up, err := net.Dial("tcp", strings.TrimPrefix(real, "http://"))
		if err != nil {
			return
		}
		defer up.Close()
		_ = up.(*net.TCPConn).SetReadBuffer(16 << 10)
		go func() { _, _ = io.Copy(up, down); up.Close() }()
		buf := make([]byte, rate/50)
		for {
			for stop.Load() {
				time.Sleep(10 * time.Millisecond)
			}
			n, err := up.Read(buf)
			if _, werr := down.Write(buf[:n]); err != nil || werr != nil {
				return
			}
			time.Sleep(time.Duration(n) * time.Second / time.Duration(rate))
		}
	}()
	w.ctl.Close()
	w.h.CP.URL = "http://" + ln.Addr().String()
	w.ctl = w.m.Connect(w.t, w.h)
	w.h.CP.URL = real
	return stop
}

func (w *sworld) serves(after string, grants ...wire.ShareItem) {
	w.t.Helper()
	w.seq++
	w.ctl.Send(&wire.InventorySnapshot{Envelope: cptest.Env(), StateID: w.m.StateID, Seq: w.seq,
		Resources: []wire.InventoryItem{cptest.Terminal(trm), cptest.Terminal(trm2), cptest.Terminal(trm3)},
		Grants:    append([]wire.ShareItem{}, grants...), AttachedBy: []wire.Attachment{}})
	for v := w.ctl.Recv(wait); v != nil; v = w.ctl.Recv(wait) {
		if _, ok := v.(*wire.InventoryAck); ok {
			return
		}
	}
	w.t.Fatalf("after %s the machine's session is closed: %d", after, w.ctl.CloseCode(time.Second))
}

// Two people who may only look send as many candidates as they may, on every connection they may open.
func TestGuestsCannotFillTheEnginesQueue(t *testing.T) {
	head := "candidate:1 1 udp 2130706431 192.0.2.10 5000 typ host generation 0 ufrag "
	for what, candidate := range map[string]string{
		"candidates as long as they pass": head + strings.Repeat("a", live.MaxCandidateBytes-len(head)),
		"candidates of 2 KB":              "candidate:" + strings.Repeat("a", 2000),
		"candidates that grow in JSON":    "candidate:" + strings.Repeat("<", 2000),
	} {
		t.Run(what, func(t *testing.T) {
			parallel(t)
			w := sharingSetup(t, false, noLeaseRounds)
			carol, _ := w.login("idp", cptest.Carol.Subject)
			type held struct {
				by *cptest.Browser
				s  wire.ShareView
			}
			var shares []held
			var grants []wire.ShareItem
			for _, b := range []*cptest.Browser{w.bob, carol} {
				for _, r := range []string{trm, trm2, trm3} {
					s := w.give(b, r, "terminal.viewer")
					shares, grants = append(shares, held{b, s}), append(grants, item(s))
				}
			}
			w.slowLink(megabit)
			w.snap(grants...)
			for i := range 30 {
				x := shares[i%len(shares)]
				r := x.by.GuestConnection(x.s.ID, w.m.ID, x.s.Resource, "auto")
				if r.Status != http.StatusCreated {
					t.Fatalf("connection %d: %d %s", i, r.Status, r.Body)
				}
				cid := cptest.Body[wire.ConnectionCreateResponse](t, r, "connection.create.response").CID
				sig := x.by.Signal()
				sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cid})
				for range live.MaxICEPerCID {
					sig.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cid, Candidate: candidate})
				}
				// Refused, once the control plane has read them all.
				sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cid})
				cptest.Expect[wire.BrowserConnectionError](t, sig, 5*time.Second)
				sig.Close()
			}
			w.serves("thirty connections of guests", grants...)
		})
	}
}

// Every pane of the owner's gathers at once, and every candidate arrives.
func TestTheOwnersBurstReachesASlowEngine(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	w.slowLink(2 * megabit)
	w.snap()
	pages := []*cptest.Socket{w.alice.Signal(), w.alice.Signal(), w.alice.Signal()}
	var cids []string
	for i, r := range []string{trm, trm2, trm3} {
		for range 8 {
			cr, _ := w.opened(pages[i], w.alice.Connections(w.m.ID, r, "auto"), true)
			cids = append(cids, cr.CID)
		}
	}
	const candidate = "candidate:842163049 1 udp 1677729535 2001:db8:1111:2222:3333:4444:5555:6666 46154 typ srflx " +
		"raddr 2001:db8:1111:2222:3333:4444:5555:7777 rport 46154 generation 0 ufrag 4ZcD network-id 1 network-cost 999"
	for range live.MaxICEPerCID {
		for i, cid := range cids {
			pages[i/8].Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cid, Candidate: candidate})
		}
	}
	got := map[string]int{}
	for range live.MaxICEPerCID * len(cids) {
		got[cptest.Expect[wire.ConnectionICE](t, w.ctl, 10*time.Second).CID]++
	}
	for _, cid := range cids {
		if got[cid] != live.MaxICEPerCID {
			t.Errorf("%d candidates of one connection, want %d", got[cid], live.MaxICEPerCID)
		}
	}
}

// An engine that reads nothing is gone, whoever's messages it leaves unread.
func TestAnEngineThatDoesNotReadIsClosed(t *testing.T) {
	for how, c := range map[string]struct {
		own    int // of the control plane's own messages, after the browser's
		within time.Duration
	}{
		"a browser's messages wait":             {own: 0, within: 15 * time.Second},
		"the control plane's own messages wait": {own: 300, within: time.Second},
	} {
		t.Run(how, func(t *testing.T) {
			parallel(t)
			w := restartSetup(t, noLeaseRounds)
			stop := w.slowLink(100 * megabit)
			w.snap()
			sig := w.alice.Signal()
			var cids []string
			for range 10 {
				cr, _ := w.opened(sig, w.alice.Connections(w.m.ID, trm, "auto"), true)
				cids = append(cids, cr.CID)
			}
			stop.Store(true)
			long := flushCandidate + strings.Repeat(" x x", 100)
			for _, cid := range cids {
				for range live.MaxICEPerCID {
					sig.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cid, Candidate: long})
				}
			}
			// Refused, once the control plane has read them all.
			sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cids[0]})
			cptest.Expect[wire.BrowserConnectionError](t, sig, 5*time.Second)
			start := time.Now()
			w.h.Core.Hub.TellEngine(w.m.ID, c.own)
			for w.h.Core.Hub.Online(w.m.ID) {
				if time.Since(start) > c.within {
					t.Fatalf("an engine that read nothing for %v has its session", c.within)
				}
				time.Sleep(10 * time.Millisecond)
			}
		})
	}
}

func TestOnlyACandidateIsPassedOn(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	for _, s := range []string{"candidate:<script>", flushCandidate} {
		sig.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cid, Candidate: s})
	}
	if ice := cptest.Expect[wire.ConnectionICE](t, w.ctl, wait); ice.Candidate != flushCandidate {
		t.Errorf("passed on %q", ice.Candidate)
	}
}

// What waits for a slow engine gives way to the control plane's own messages, and a restart ends what
// its connection sent before.
func TestARestartGoesBeforeWhatWaits(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	stop := w.slowLink(100 * megabit)
	w.snap()
	sig := w.alice.Signal()
	restarting, _ := w.own(sig, "auto")
	var cids []string
	others := w.alice.Signal()
	for range 10 {
		cr, _ := w.opened(others, w.alice.Connections(w.m.ID, trm, "auto"), true)
		cids = append(cids, cr.CID)
	}
	stop.Store(true)
	send := func(by *cptest.Socket, cid, candidate string, n int) {
		for range n {
			by.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cid, Candidate: candidate})
		}
	}
	for _, cid := range cids {
		send(others, cid, flushCandidate+strings.Repeat(" x x", 100), live.MaxICEPerCID)
	}
	// Refused, once the control plane has read them all.
	others.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cids[0]})
	cptest.Expect[wire.BrowserConnectionError](t, others, 5*time.Second)
	send(sig, restarting, flushCandidate, 1)
	askRestart(sig, restarting)
	cptest.Expect[wire.ConnectionRestarting](t, sig, 5*time.Second)
	send(sig, restarting, "", 1)
	stop.Store(false)
	restarted, after := false, 0
	for {
		switch m := w.ctl.Recv(5 * time.Second).(type) {
		case nil:
			t.Fatalf("restarted %v, and nothing of the new round; close %d", restarted, w.ctl.CloseCode(0))
		case *wire.ConnectionRestart:
			restarted = true
		case *wire.ConnectionICE:
			switch {
			case m.CID != restarting:
				if restarted {
					after++
				}
			case !restarted || m.Candidate != "":
				t.Fatalf("a candidate of the round before was passed on, restarted %v", restarted)
			default:
				if after == 0 {
					t.Error("the restart waited for every candidate before it")
				}
				return
			}
		}
	}
}

func TestConnectionsTakeTurns(t *testing.T) {
	q := live.NewForwards()
	for _, m := range []string{"a1", "a2", "a3"} {
		q.Add("a", turn.Shared, m)
	}
	q.Add("gone", turn.Shared, "g1")
	q.Add("b", turn.Shared, "b1")
	q.Add("b", turn.Shared, "b2")
	q.Ended["gone"] = true
	var got []string
	for m := q.Next(); m != ""; m = q.Next() {
		got = append(got, m)
	}
	if want := []string{"a1", "b1", "a2", "b2", "a3"}; !slices.Equal(got, want) {
		t.Errorf("passed on %v, want %v", got, want)
	}
}

func TestWhatWaitsIsBounded(t *testing.T) {
	q := live.NewForwards()
	count := func() (n int) {
		for q.Next() != "" {
			n++
		}
		return n
	}
	kb := strings.Repeat("x", 1<<10)
	for range 2 { // what was passed on or dropped makes room again
		for range 9 << 10 {
			q.Add("guests", turn.Shared, kb)
		}
		q.Add("owners", turn.Own, kb)
		if n := count(); n != 8<<10+1 {
			t.Errorf("%d KiB waited, want the guests' 8 MiB and the owner's one", n)
		}
		for range 9 << 10 {
			q.Add("gone", turn.Shared, kb)
		}
		q.Ended["gone"] = true
		if n := count(); n != 0 {
			t.Errorf("%d of an ended connection passed on", n)
		}
		q.Ended["gone"] = false
	}
}

func TestCandidatesAreWhatICEWrites(t *testing.T) {
	for _, s := range []string{
		"",
		"candidate:842163049 1 udp 1677729535 203.0.113.7 46154 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag 4ZcD network-cost 999",
		"candidate:1 1 udp 2113937151 6f1c3a52-6d3c-4f5e-9d3a-0c1b2a3d4e5f.local 51234 typ host generation 0 ufrag a+/B network-id 1 network-cost 50",
		"candidate:0 1 UDP 2122252543 2001:db8::1 50000 typ host",
		"candidate:3 1 TCP 2105458943 192.0.2.10 9 typ host tcptype active",
		"candidate:5 1 udp 41885439 198.51.100.4 3478 typ relay raddr 203.0.113.7 rport 46154",
		"candidate:" + strings.Repeat("4", 32) + " 256 tcp 4294967295 2001:db8:1111:2222:3333:4444:5555:6666 65535 typ relay " +
			"raddr 2001:db8:1111:2222:3333:4444:5555:7777 rport 65535 tcptype passive generation 0 ufrag " +
			strings.Repeat("a", 256) + " network-id 10 network-cost 999",
	} {
		if !live.IsCandidate(s) {
			t.Errorf("refused %q", s)
		}
	}
	for _, s := range []string{
		"candidate:" + strings.Repeat("a", 300),
		"candidate:1 1 udp 1 192.0.2.10 5000 typ host x <",
		"candidate:1 1 udp 1 <b> 5000 typ host",
		"candidate:1 1 udp 1 192.0.2.10 5000 typ host\n",
		flushCandidate + strings.Repeat(" x x", 200),
	} {
		if live.IsCandidate(s) {
			t.Errorf("took %q", s)
		}
	}
}
