// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"errors"
	"fmt"
	"net"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/transport/v5"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func anInterface(name string, addrs ...string) *transport.Interface {
	i := transport.NewInterface(net.Interface{Index: 1, Name: name, Flags: net.FlagUp})
	for _, a := range addrs {
		ip, n, err := net.ParseCIDR(a)
		if err != nil {
			panic(err)
		}
		i.AddAddress(&net.IPNet{IP: ip, Mask: n.Mask})
	}
	return i
}

// listed waits until the engine has a list and no listing runs, so that the next connection
// begins one of its own instead of sharing the last.
func (h *harness) listed() {
	h.t.Helper()
	l := h.engine.addresses
	waitFor(h.t, func() bool {
		l.mu.Lock()
		defer l.mu.Unlock()
		return l.running == nil && l.kept != nil
	}, "the listing over")
}

// Each connection lists the addresses once, whatever the servers it gathers from, and a relayed
// one, which offers none of them, does not wait for a list.
func TestAddressesAreListedOncePerConnection(t *testing.T) {
	parallel(t)
	var lists atomic.Int32
	h := newHarness(t, harnessOpts{turn: true, hooks: hooks{listAddresses: func() ([]*transport.Interface, error) {
		lists.Add(1)
		return listAddresses()
	}}})
	h.listed()
	for n := int32(2); n <= 3; n++ {
		b := h.newBrowser(browserOpts{res: trmA})
		h.expectEstablished(b.cid)
		b.handshake()
		h.listed()
		if got := lists.Load(); got != n {
			t.Fatalf("%d listings after connection %d, want %d", got, n-1, n)
		}
	}
	b := h.newBrowser(browserOpts{res: trmA, transport: "relay", permitMut: relayPermit})
	h.expectEstablished(b.cid)
	if got := lists.Load(); got != 3 {
		t.Fatalf("a relayed connection listed the addresses: %d listings, want 3", got)
	}
}

// A listing held up in the kernel must not hold up the offer: the connection goes on with the
// addresses of the last one, and the log says how long the slow one took, without an address.
func TestConnectsWhileListingIsHeldUp(t *testing.T) {
	parallel(t)
	var hold atomic.Bool
	free := make(chan struct{})
	var logs syncBuffer
	h := newHarness(t, harnessOpts{logTo: &logs, hooks: hooks{listAddresses: func() ([]*transport.Interface, error) {
		if !hold.Load() {
			return listAddresses()
		}
		late := time.After(addressesLate)
		<-free
		<-late
		// Three addresses, which tells its line from that of any other listing that was slow.
		return []*transport.Interface{anInterface("eth0", "192.0.2.1/24", "192.0.2.2/24", "192.0.2.3/24")}, nil
	}}})
	h.establish(browserOpts{res: trmA})
	h.listed()
	hold.Store(true)
	h.establish(browserOpts{res: trmA})
	close(free)
	var line string
	waitUntil(t, "the slow listing logged", func() bool {
		for l := range strings.Lines(logs.String()) {
			if strings.Contains(l, "listing this machine's addresses took ") && strings.Contains(l, "(3 addresses)") {
				line = l
			}
		}
		return line != ""
	})
	if anIPv4.MatchString(line) {
		t.Fatalf("an address in the log: %s", line)
	}
}

// The first connection of a new engine has no list to fall back on: it waits for the one begun
// at the start, and ends with its lease if that never comes.
func TestFirstConnectionWaitsForTheFirstList(t *testing.T) {
	parallel(t)
	free := make(chan struct{})
	h := newHarness(t, harnessOpts{fakeClock: true, hooks: hooks{listAddresses: func() ([]*transport.Interface, error) {
		<-free
		return listAddresses()
	}}})
	lost := h.newBrowser(browserOpts{res: trmA})
	waitFor(t, func() bool { return h.engine.conn(lost.cid) != nil }, "the connection begun")
	h.clock.Advance(protocol.HandshakeDeadline + time.Second)
	if e := h.expectConnError(lost.cid); e.Reason != "lease" {
		t.Fatalf("%+v", e)
	}
	b := h.newBrowser(browserOpts{res: trmA})
	waitFor(t, func() bool { return h.engine.conn(b.cid) != nil }, "the connection begun")
	close(free)
	h.expectEstablished(b.cid)
	b.handshake()
}

// With more addresses than may be sent, the relay candidate and the end of the candidates still
// reach the browser, and no more than the control plane passes on.
func TestManyAddressesLeaveRoomForTheRelay(t *testing.T) {
	parallel(t)
	own, err := listAddresses()
	if err != nil {
		t.Fatal(err)
	}
	var ip *net.IPNet
	for _, i := range own {
		addrs, _ := i.Addrs()
		for _, a := range addrs {
			if n := a.(*net.IPNet); i.Flags&net.FlagLoopback == 0 && n.IP.To4() != nil {
				ip = n
			}
		}
	}
	if ip == nil {
		t.Fatal("this test needs an address other than loopback")
	}
	h := newHarness(t, harnessOpts{turn: true, hooks: hooks{listAddresses: func() ([]*transport.Interface, error) {
		var ifs []*transport.Interface
		for k := range 150 {
			ifs = append(ifs, anInterface(fmt.Sprintf("br-%d", k), ip.String()))
		}
		return ifs, nil
	}}})
	b := h.newBrowser(browserOpts{res: trmA, noAnswer: true})
	sent, kinds := 0, map[string]int{}
	h.expect(func(v any) bool {
		m, ok := v.(*wire.ConnectionICE)
		if !ok || m.CID != b.cid {
			return false
		}
		sent++
		if m.Candidate != "" {
			kinds[candidateType(m.Candidate)]++
		}
		return m.Candidate == ""
	}, "the end of the engine's candidates")
	if kinds["relay"] == 0 || kinds["host"] == 0 || sent > wire.MaxICEPerCID {
		t.Fatalf("%d messages, %v: want host and relay candidates and at most %d", sent, kinds, wire.MaxICEPerCID)
	}
	b = h.establish(browserOpts{res: trmA})
	h.mu.Lock()
	defer h.mu.Unlock()
	// Not a restart's offer: it names the candidates gathered by then, and may weigh more.
	signals := append(slices.Clone(h.log), any(&wire.ConnectionICE{Envelope: env(), CID: b.cid,
		Candidate: "candidate:3835024012 1 tcp 1694441215 2001:db8:1111:2222:3333:4444:5555:6666 48832 typ srflx " +
			"raddr 2001:db8:1111:2222:3333:4444:5555:7777 rport 48832 tcptype passive ufrag jQeoswLiwtMWxYgG generation 0"}))
	for _, v := range signals {
		switch v.(type) {
		case *wire.ConnectionOffer, *wire.ConnectionICE, *wire.ConnectionEstablished, *wire.EngineConnectionError:
			msg, err := wire.EncodeV(wire.ChanControl, engineVersion, v)
			if err != nil {
				t.Fatal(err)
			}
			if len(msg) > wire.SignalBytes {
				t.Errorf("%d bytes, want at most %d: %s", len(msg), wire.SignalBytes, msg)
			}
		}
	}
}

func TestAddressListKeepsTheLastGoodOne(t *testing.T) {
	parallel(t)
	type result struct {
		name string
		err  error
	}
	results := make(chan result)
	l := &addressList{late: time.Millisecond, logf: func(string, ...any) {}, list: func() ([]*transport.Interface, error) {
		r := <-results
		return []*transport.Interface{anInterface(r.name, "192.0.2.1/24")}, r.err
	}}
	over := make(chan struct{})
	time.AfterFunc(waitLong, func() { close(over) })
	get := func() string {
		ifs, err := l.get(nil, over)
		if err != nil {
			return err.Error()
		}
		return ifs[0].Name
	}
	settled := func() {
		waitFor(t, func() bool { l.mu.Lock(); defer l.mu.Unlock(); return l.running == nil }, "the listing over")
	}
	go func() { results <- result{err: errors.New("no")} }()
	if got := get(); got != "addresses: no" {
		t.Fatalf("a failure with nothing kept: %q", got)
	}
	settled()
	go func() { results <- result{name: "a"} }()
	if got := get(); got != "a" {
		t.Fatalf("the first list: %q", got)
	}
	settled()
	// Both late: they share one listing, which the next connection then has.
	if first, second := get(), get(); first != "a" || second != "a" {
		t.Fatalf("while late: %q, %q", first, second)
	}
	results <- result{name: "b"}
	settled()
	if got := get(); got != "b" {
		t.Fatalf("after the late one ended: %q", got)
	}
	results <- result{err: errors.New("no")}
	settled()
	if got := get(); got != "b" {
		t.Fatalf("after a failure: %q", got)
	}
	results <- result{name: "c"}
}

func TestUsefulAddressesFirst(t *testing.T) {
	var got []string
	for _, i := range usefulFirst([]*transport.Interface{
		anInterface("lo", "127.0.0.1/8", "::1/128"),
		anInterface("docker0", "172.17.0.1/16", "fe80::1/64"),
		anInterface("br-0a1b", "172.18.0.1/16"),
		anInterface("veth12", "fe80::2/64"),
		anInterface("wlan0", "192.0.2.7/24", "2001:db8::7/64", "fe80::7/64"),
		anInterface("br0", "192.0.2.8/24"),
	}) {
		addrs, err := i.Addrs()
		if err != nil {
			t.Fatal(err)
		}
		for _, a := range addrs {
			got = append(got, i.Name+" "+a.(*net.IPNet).IP.String())
		}
	}
	want := []string{
		"lo 127.0.0.1", "lo ::1", "wlan0 192.0.2.7", "wlan0 2001:db8::7", "br0 192.0.2.8",
		"docker0 172.17.0.1", "br-0a1b 172.18.0.1",
		"docker0 fe80::1", "veth12 fe80::2", "wlan0 fe80::7",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("got  %q\nwant %q", got, want)
	}
}

func TestARestartOffersTheAddressesOfNow(t *testing.T) {
	parallel(t)
	var back atomic.Bool
	h := newHarness(t, harnessOpts{turn: true, cp: restartCP, hooks: hooks{listAddresses: func() ([]*transport.Interface, error) {
		if !back.Load() {
			return nil, nil
		}
		return listAddresses()
	}}})
	b := h.establish(browserOpts{res: trmA})
	offered := func() bool {
		h.mu.Lock()
		defer h.mu.Unlock()
		return slices.ContainsFunc(h.log, func(v any) bool {
			m, ok := v.(*wire.ConnectionICE)
			return ok && m.CID == b.cid && candidateType(m.Candidate) == "host"
		})
	}
	if offered() {
		t.Fatal("an address offered of a machine that has none")
	}
	back.Store(true)
	h.askRestart(b, nil)
	waitFor(t, offered, "the machine's address among the restart's candidates")
}
