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
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/relay"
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
		// Before it connects: a smaller buffer than the window it has offered drops the acknowledgements of what it sends.
		small := net.Dialer{Control: func(_, _ string, c syscall.RawConn) (err error) {
			if cerr := c.Control(func(fd uintptr) { err = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_RCVBUF, 16<<10) }); cerr != nil {
				return cerr
			}
			return err
		}}
		up, err := small.Dial("tcp", strings.TrimPrefix(real, "http://"))
		if err != nil {
			return
		}
		defer up.Close()
		go func() { _, _ = io.Copy(up, down); up.Close() }()
		buf := make([]byte, rate/50)
		free := time.Now() // when the link has carried what it was given
		for {
			for stop.Load() {
				time.Sleep(10 * time.Millisecond)
			}
			n, err := up.Read(buf)
			if _, werr := down.Write(buf[:n]); err != nil || werr != nil {
				return
			}
			// A late wake is made up for, a pause of the sender's is not.
			if late := time.Now().Add(-100 * time.Millisecond); free.Before(late) {
				free = late
			}
			free = free.Add(time.Duration(n) * time.Second / time.Duration(rate))
			time.Sleep(time.Until(free))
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
				allRead(t, sig, cid)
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
			allRead(t, sig, cids[0])
			start := time.Now()
			w.h.Core.Hub.TellEngine(t, w.m.ID, c.own)
			for w.h.Core.Hub.Online(w.m.ID) {
				if time.Since(start) > c.within {
					t.Fatalf("an engine that read nothing for %v has its session", c.within)
				}
				time.Sleep(10 * time.Millisecond)
			}
		})
	}
}

// An engine pings on a timer, so also while what is written to it waits for its link.
func TestASlowEngineIsHeardAfterItsPing(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	stop := w.slowLink(100 * megabit)
	w.snap()
	waiting, _ := w.h.Core.Hub.EngineHeld(t, w.m.ID)
	sig := w.alice.Signal()
	ended, _ := w.own(sig, "auto")
	var cids []string
	for range 8 {
		cr, _ := w.opened(sig, w.alice.Connections(w.m.ID, trm2, "auto"), false)
		cids = append(cids, cr.CID)
	}
	stop.Store(true)
	for _, cid := range cids {
		sig.Send(&wire.BrowserConnectionAnswer{Envelope: cptest.Env(), CID: cid, SDP: strings.Repeat("a", 64<<10)})
	}
	allRead(t, sig, ended)
	if own, _ := waiting(); own == 0 {
		t.Fatal("nothing waits for the link: the test shows nothing")
	}
	w.ctl.Ping()
	w.ctl.Send(&wire.ConnectionClosed{Envelope: cptest.Env(), CID: ended, Reason: "peer"})
	if m := cptest.Expect[wire.ConnectionClosed](t, sig, 5*time.Second); m.CID != ended {
		t.Errorf("connection.closed %+v", m)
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

// What waits for a slow engine gives way to the control plane's own messages, and is thrown away once
// its connection has restarted, ended or lost its browser.
func TestARestartGoesBeforeWhatWaits(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	stop := w.slowLink(100 * megabit)
	w.snap()
	sig, leaving, others := w.alice.Signal(), w.alice.Signal(), w.alice.Signal()
	restarting, _ := w.own(sig, "auto")
	ended, _ := w.own(sig, "auto")
	left, _ := w.own(leaving, "auto")
	var cids []string
	for range 9 {
		cr, _ := w.opened(others, w.alice.Connections(w.m.ID, trm2, "auto"), true)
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
	allRead(t, others, cids[0])
	for _, cid := range []string{restarting, ended} {
		send(sig, cid, flushCandidate, 1)
	}
	send(leaving, left, flushCandidate, 1)
	allRead(t, leaving, left)
	w.orphaned(leaving, left)
	askRestart(sig, restarting)
	cptest.Expect[wire.ConnectionRestarting](t, sig, 5*time.Second)
	w.ctl.Send(&wire.ConnectionClosed{Envelope: cptest.Env(), CID: ended, Reason: "peer"})
	cptest.Expect[wire.ConnectionClosed](t, sig, 5*time.Second)
	send(sig, restarting, "", 1)
	stop.Store(false)
	restarted, renewed, after := false, false, 0
	for {
		switch m := w.ctl.Recv(5 * time.Second).(type) {
		case nil:
			t.Fatalf("restarted %v, and nothing of the new round; close %d", restarted, w.ctl.CloseCode(0))
		case *wire.ConnectionRestart:
			restarted = true
		case *wire.ConnectionICE:
			switch {
			case m.CID == ended:
				t.Fatal("a candidate of a connection that ended was passed on")
			case m.CID == left:
				t.Fatal("a candidate of a connection without its browser was passed on")
			case m.CID == restarting && (!restarted || m.Candidate != ""):
				t.Fatalf("a candidate of the round before was passed on, restarted %v", restarted)
			case m.CID == restarting:
				renewed = true
			case restarted:
				after++
			}
		}
		if renewed && after > 2*len(cids) { // each connection has had its turn
			return
		}
	}
}

func TestARefusedRestartKeepsWhatWaits(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withAllowance, noLeaseRounds)
	stop := w.slowLink(100 * megabit)
	w.snap()
	sig := w.alice.Signal()
	(&alive{t: t, h: w.h}).tick(0)
	cr, _ := w.opened(sig, w.alice.Connections(w.m.ID, trm, "relay"), true)
	var others []string
	for range 9 {
		o, _ := w.own(sig, "auto")
		others = append(others, o)
	}
	stop.Store(true)
	for _, cid := range others {
		for range live.MaxICEPerCID {
			sig.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cid, Candidate: flushCandidate + strings.Repeat(" x x", 100)})
		}
	}
	sig.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cr.CID, Candidate: flushCandidate})
	allRead(t, sig, cr.CID)
	w.h.Clock.Advance(relay.StaleAfter + time.Second)
	askRestart(sig, cr.CID)
	if e := cptest.Expect[wire.BrowserConnectionError](t, sig, wait); e.CID != cr.CID {
		t.Fatalf("connection.error %+v", e)
	}
	stop.Store(false)
	for {
		switch m := w.ctl.Recv(5 * time.Second).(type) {
		case nil:
			t.Fatal("what waited was thrown away by a restart that was refused")
		case *wire.ConnectionRestart:
			t.Fatal("the restart was not refused")
		case *wire.ConnectionICE:
			if m.CID == cr.CID {
				return
			}
		}
	}
}

// Two guests open sixty connections within their limits and restart each. They fill and leave most, and
// answer on the rest at once.
func TestGuestsDoNotHoldUpTheOwner(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds, timing(func(tm *live.Timing) {
		tm.LeaseExtend, tm.Lease, tm.ShareSweep = time.Hour, 2*time.Hour, time.Hour
		tm.Idle, tm.Handshake = time.Minute, time.Minute
	}))
	carol, _ := w.login("idp", cptest.Carol.Subject)
	type held struct {
		by *cptest.Browser
		s  wire.ShareView
	}
	var shares []held
	var grants []wire.ShareItem
	for _, r := range []string{trm, trm2, trm3} {
		for _, b := range []*cptest.Browser{w.bob, carol} {
			s := w.give(b, r, "terminal.viewer")
			shares, grants = append(shares, held{b, s}), append(grants, item(s))
		}
	}
	stop := w.slowLink(megabit)
	w.snap(grants...)
	waiting, _ := w.h.Core.Hub.EngineHeld(t, w.m.ID)
	got := make(chan any, 1<<16)
	go func() {
		for v := w.ctl.Recv(time.Minute); v != nil; v = w.ctl.Recv(time.Minute) {
			got <- v
		}
	}()
	head := flushCandidate + " ufrag "
	longest := head + strings.Repeat("a", live.MaxCandidateBytes-len(head))
	answer := func(sig *cptest.Socket, cid string) {
		sig.Send(&wire.BrowserConnectionAnswer{Envelope: cptest.Env(), CID: cid, SDP: strings.Repeat("a", 64<<10)})
	}
	stay := map[string]*cptest.Socket{}
	for i := range 60 {
		x := shares[i%len(shares)]
		sig := x.by.Signal()
		cr := cptest.Body[wire.ConnectionCreateResponse](t,
			x.by.GuestConnection(x.s.ID, w.m.ID, x.s.Resource, "auto"), "connection.create.response")
		sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
		allRead(t, sig, cr.CID)
		w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cr.CID})
		cptest.Expect[wire.ConnectionEstablished](t, sig, 10*time.Second)
		askRestart(sig, cr.CID)
		cptest.Expect[wire.ConnectionRestarting](t, sig, 10*time.Second)
		if i >= 48 { // two of each person's on each terminal may stay
			stay[cr.CID] = sig
			continue
		}
		answer(sig, cr.CID)
		for range live.MaxICEPerCID {
			sig.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cr.CID, Candidate: longest})
		}
		allRead(t, sig, cr.CID)
		w.orphaned(sig, cr.CID)
	}
	stop.Store(true)
	for cid, sig := range stay {
		answer(sig, cid)
		allRead(t, sig, cid)
	}
	sig := w.alice.Signal()
	cr := cptest.Body[wire.ConnectionCreateResponse](t, w.alice.Connections(w.m.ID, trm, "auto"), "connection.create.response")
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cr.CID})
	allRead(t, sig, cr.CID)
	before, _ := waiting()
	sig.Send(&wire.BrowserConnectionAnswer{Envelope: cptest.Env(), CID: cr.CID, SDP: strings.Repeat("a=x\r\n", 200)})
	for range 20 {
		sig.Send(&wire.ConnectionICE{Envelope: cptest.Env(), CID: cr.CID, Candidate: flushCandidate})
	}
	allRead(t, sig, cr.CID)
	after, shared := waiting()
	own := after - before
	if others := before + shared; own == 0 || others <= 64<<10 {
		t.Fatalf("%d bytes of the owner's and %d of the guests' wait for the link, want some and more than one answer: the test shows nothing", own, others)
	}
	stop.Store(false)
	requested, guests := false, 0
	for n := 0; n < 20; {
		select {
		case v := <-got:
			switch m := v.(type) {
			case *wire.ConnectionRequest:
				requested = requested || m.CID == cr.CID
			case *wire.ConnectionAnswer:
				if requested && m.CID != cr.CID {
					guests += len(m.SDP)
				}
			case *wire.ConnectionICE:
				if m.CID == cr.CID {
					n++
				} else if requested {
					guests += len(m.Candidate)
				}
			}
		case <-time.After(time.Minute):
			t.Fatalf("%d of the owner's 20 candidates, and nothing for a minute", n)
		}
	}
	t.Logf("%d bytes of the guests' went ahead of the owner's %d", guests, own)
	if guests > own+64<<10 {
		t.Errorf("%d bytes of the guests' went ahead of the owner's %d, want at most as many and one answer of 64 KiB", guests, own)
	}
}

func TestWhatWaitedIsFreedWithTheSession(t *testing.T) {
	parallel(t)
	w := restartSetup(t, noLeaseRounds)
	s := w.share(trm, "terminal.viewer")
	stop := w.slowLink(100 * megabit)
	w.snap(item(s))
	waiting, held := w.h.Core.Hub.EngineHeld(t, w.m.ID)
	sig := w.bob.Signal()
	cid := w.guest(sig, s).CID
	own := w.alice.Signal()
	var cids []string
	for range 8 {
		cr, _ := w.opened(own, w.alice.Connections(w.m.ID, trm2, "auto"), false)
		cids = append(cids, cr.CID)
	}
	stop.Store(true)
	for _, c := range cids {
		own.Send(&wire.BrowserConnectionAnswer{Envelope: cptest.Env(), CID: c, SDP: strings.Repeat("a", 64<<10)})
	}
	allRead(t, own, cids[0])
	sig.Send(&wire.BrowserConnectionAnswer{Envelope: cptest.Env(), CID: cid, SDP: strings.Repeat("a", 64<<10)})
	allRead(t, sig, cid)
	if own, shared := waiting(); own == 0 || shared < 64<<10 || shared > 65<<10 {
		t.Fatalf("%d bytes of the owner's and %d of the guest's wait for a machine that does not read, want some and the guest's answer", own, shared)
	}
	w.ctl.Close()
	stop.Store(false)
	eventually(t, "nothing waiting for the ended session", func() bool { own, shared := waiting(); return own+shared == 0 })
	if !w.h.Core.Hub.HoldsConn(cid) {
		t.Fatal("the guest's connection ended with the session: the test shows nothing")
	}
	eventually(t, "the ended session freed", func() bool { return !held() })
}

// Twice what was asked for is what Linux says it gave.
func TestTheEnginesSendBufferIsSet(t *testing.T) {
	parallel(t)
	w := restartSetup(t)
	n, err := w.h.Core.Hub.EngineSendBuffer(t, w.m.ID)
	if err != nil || n != 256<<10 {
		t.Errorf("the send buffer is %d, %v, want 256 KiB", n, err)
	}
}

// allRead returns once the control plane has read all that sig sent: a second open is refused.
func allRead(t *testing.T, sig *cptest.Socket, cid string) {
	t.Helper()
	sig.Send(&wire.ConnectionOpen{Envelope: cptest.Env(), CID: cid})
	cptest.Expect[wire.BrowserConnectionError](t, sig, 10*time.Second)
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

// The guests' answer of sixty-four KiB is paid for by as much of the owner's.
func TestOwnerAndGuestsTakeTurnsByBytes(t *testing.T) {
	q := live.NewForwards()
	for _, c := range []string{"g1", "g2", "g3"} {
		q.Add(c, turn.Shared, strings.Repeat(c[1:], 100))
	}
	for i := range 12 {
		q.Add("own", turn.Own, "o"+strings.Repeat(string(rune('a'+i)), 9))
	}
	var got []byte
	for m := q.Next(); m != ""; m = q.Next() {
		got = append(got, m[0])
	}
	if want := "o1oooooooooo2o3"; string(got) != want {
		t.Errorf("passed on in the order %s, want %s", got, want)
	}
}

// The machines' line is one more: what they send each other costs the owner no more than the guests do.
func TestMachinesTakeTheirTurnBesideTheOwnerAndGuests(t *testing.T) {
	q := live.NewForwards()
	for _, c := range []string{"m1", "m2", "m3"} {
		q.Add(c, turn.Machines, strings.Repeat("m", 100))
	}
	q.Add("g", turn.Shared, strings.Repeat("g", 50))
	for range 12 {
		q.Add("own", turn.Own, strings.Repeat("o", 10))
	}
	var got []byte
	for m := q.Next(); m != ""; m = q.Next() {
		got = append(got, m[0])
	}
	if want := "ogmoooooooooomom"; string(got) != want {
		t.Errorf("passed on in the order %s, want %s", got, want)
	}
	for range 9 << 10 {
		q.Add("m", turn.Machines, strings.Repeat("m", 1<<10))
	}
	q.Add("own", turn.Own, "o")
	q.Add("g", turn.Shared, "g")
	n := map[byte]int{}
	for m := q.Next(); m != ""; m = q.Next() {
		n[m[0]]++
	}
	if n['o'] != 1 || n['g'] != 1 || n['m'] != live.ForwardedBytes>>10 {
		t.Errorf("waited: %v, want the owner's and the guests' beside the machines' 8 MiB", n)
	}
}

// What a line did not send while nothing waited in it is no credit: it takes turns from where the others are.
func TestALineThatStartsLateTakesTurns(t *testing.T) {
	for name, late := range map[string]turn.Pool{"guests": turn.Shared, "machines": turn.Machines} {
		q := live.NewForwards()
		for range 25 {
			q.Add("own", turn.Own, "o")
		}
		for range 20 {
			q.Next()
		}
		for range 5 {
			q.Add("late", late, "l")
		}
		var got string
		for m := q.Next(); m != ""; m = q.Next() {
			got += m
		}
		if want := "lololololo"; got != want {
			t.Errorf("%s: passed on in the order %s, want %s", name, got, want)
		}
	}
}

func TestWhatWasPassedOnIsFreed(t *testing.T) {
	q := live.NewForwards()
	held := q.AddHeld("a", turn.Shared, 64<<10)
	q.Add("a", turn.Shared, "the next")
	if !held() {
		t.Fatal("what waits is not in memory: the test shows nothing")
	}
	if n := len(q.Next()); n != 64<<10 {
		t.Fatalf("%d bytes passed on", n)
	}
	if held() {
		t.Error("a message is in memory after it was passed on")
	}
	if q.Next() != "the next" {
		t.Error("the next message is lost")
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
		q.Add("guests", turn.Shared, kb)
		if n := count(); n != 1 {
			t.Errorf("%d passed on, want the one that took the place of an ended connection's", n)
		}
		q.Ended["gone"] = false
	}
	q.Close()
	q.Add("owners", turn.Own, kb)
	if n := count(); n != 0 {
		t.Errorf("%d waited after the session had ended", n)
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
		"candidate:842163049 1 udp 1677729535 2001:db8::7 46154 typ srflx raddr :: rport 0 generation 0 ufrag 4ZcD network-cost 999",
		"candidate:1467250027 1 tcp 1518280447 9b36eaac-bb2e-49bb-bb78-21c41c499900.local 9 typ host tcptype active generation 0 ufrag Hx2k",
		"candidate:1 1 udp 1845501695 203.0.113.7 46154 typ prflx raddr 10.0.0.1 rport 5000",
		"candidate:1 1 udp 41885439 198.51.100.4 3478 typ relay raddr 203.0.113.7 rport 46154 generation 0 ufrag 4ZcD network-id 1 network-cost 50 vpn 1",
		"candidate:1 256 udp 1 192.0.2.1 65535 typ host x a@b y <&>",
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
		"candidate:a_b 1 udp 1 192.0.2.1 5000 typ host",
		"candidate:1 1 u<p 1 192.0.2.1 5000 typ host",
		"candidate:1 1 udp 1 192.0.2.1 5000 typ h<st",
		"candidate:1 1 udp 1 192.0.2.1 5000 typ host x<y 1",
		"candidate:1 1 udp 1 .... 5000 typ host",
		"candidate:1 1 udp 00000000001 192.0.2.1 5000 typ host",
		"candidate:1 1 udp 1 <b> 5000 typ host",
		"candidate:1 1 udp 1 ....:::: 5 typ host",
		"candidate:1 1 udp 1 fe80::1%en0 5000 typ host",
		"candidate:1 1 udp 1 192.0.2.1 65536 typ host",
		"candidate:1 0 udp 1 192.0.2.1 5000 typ host",
		"candidate:1 257 udp 1 192.0.2.1 5000 typ host",
		"candidate:1 1 udp 4294967296 192.0.2.1 5000 typ host",
		"candidate:1 1 udp +1 192.0.2.1 5000 typ host",
		"candidate:1 1 udp 1 192.0.2.1 5000 type host",
		"candidate:1 1 udp 1 192.0.2.1 5000 typ host x",
		"candidate:1 1 udp 1 192.0.2.1 5000 typ host raddr <b> rport 0",
		"candidate:1 1 udp 1 192.0.2.1 5000 typ host rport 65536",
		"candidate:1 1 udp 1 192.0.2.1  5000 typ host",
		"candidate:1 1 udp 1 192.0.2.1 5000 typ host ",
		"candidate:1 1 udp 1 192.0.2.1 5000 typ host x a\n",
		flushCandidate + strings.Repeat(" x x", 200),
	} {
		if live.IsCandidate(s) {
			t.Errorf("took %q", s)
		}
	}
}
