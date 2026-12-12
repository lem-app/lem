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

//go:build e2e

package probe

// The relay's per-user limits (ADR-0006 §3.6, stage 1) on the pinned coturn,
// and the measurements H1, H2 and H6 of that section. This file sorts before
// probe_test.go, so these tests run first, on a coturn no earlier test has
// left allocations on, and before the other tests spend alice's connection
// and mint limits.
//
// A harvested credential is modelled exactly: a TURN client (pion/turn, as
// an app's own script would use one) allocating with credentials the CP
// minted for alice's connections. "Free" below is how many allocations
// coturn still grants alice: user-quota minus what she holds, the one
// count of her allocations coturn shows from outside.

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/turn/v4"

	cpturn "github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// deploy/coturn/turnserver.conf, which the harness's coturn runs.
const (
	userQuota = 16
	maxBPS    = 625_000
	// max-allocate-lifetime, and coturn's floor on a Refresh's lifetime
	// (STUN_MIN_ALLOCATE_LIFETIME).
	maxAllocateLifetime = 120 * time.Second
	refreshLifetime     = 600 * time.Second
)

// ADR-0015 §7.7 (M-3): a relay-only connection holds one allocation per
// end, over UDP when UDP reaches the relay (TCP and TLS only when it does
// not), so one user holds userQuota / 2 relay-only connections; M-3's stop
// rule asks for at least relayPanes. Before the fix: 4 with pion at both
// ends (2 ends x turn: and turns:), 5 with Chromium.
const (
	relayPerConnection = 2
	relayPanes         = 4
)

// relayCred is one TURN credential: coturn's address, username, password.
type relayCred struct{ Server, User, Pass string }

// credFrom is the turn: entry of a connection's ICE servers.
func credFrom(t testing.TB, ice []wire.ICEServer) relayCred {
	t.Helper()
	for _, s := range ice {
		for _, u := range s.URLs {
			if s.Username != "" && strings.HasPrefix(u, "turn:") {
				hp, _, _ := strings.Cut(strings.TrimPrefix(u, "turn:"), "?")
				return relayCred{Server: hp, User: s.Username, Pass: s.Credential}
			}
		}
	}
	t.Fatalf("no turn: credential in %+v", ice)
	return relayCred{}
}

// mintCred is a credential the CP mints for b's user: a connection request
// for resource that is never opened, as a frame's script could make. It
// waits out the connection rate limits.
func mintCred(t testing.TB, b *Browser, machine, resource string) relayCred {
	t.Helper()
	deadline := time.Now().Add(2 * time.Minute)
	for {
		_, der, _ := newCert()
		st, code, cr := b.CreateConnection(machine, resource, "auto", protocol.CertificateFingerprint(der))
		if st == http.StatusCreated {
			return credFrom(t, cr.ICEServers)
		}
		if code != "rate_limited" || time.Now().After(deadline) {
			t.Fatalf("connection request: %d %s", st, code)
		}
		time.Sleep(2 * time.Second)
	}
}

// handleOf is the relay handle in a username, <expiry>:<h>.
func handleOf(t testing.TB, user string) string {
	t.Helper()
	g := regexp.MustCompile(`^\d+:([a-z2-7]{16})$`).FindStringSubmatch(user)
	if g == nil {
		t.Fatalf("SECURE: username %q is not <expiry>:<relay handle>", user)
	}
	return g[1]
}

// selfMinted is a credential for handle minted with the harness's TURN
// secret, as the CP mints: another user's (bob has no machine to connect
// to), or alice's past the CP's mint limit.
func selfMinted(t testing.TB, server, handle string, ttl time.Duration) relayCred {
	t.Helper()
	secret := os.Getenv("LEM_E2E_TURN_SECRET")
	if secret == "" {
		t.Fatal("precondition: LEM_E2E_TURN_SECRET is not set (e2e/compose.yaml)")
	}
	user := fmt.Sprintf("%d:%s", time.Now().Add(ttl).Unix(), handle)
	return relayCred{Server: server, User: user, Pass: cpturn.Credential(secret, user)}
}

// allocation is one TURN allocation on its own socket.
type allocation struct {
	sock   net.PacketConn
	client *turn.Client
	relay  net.PacketConn
}

func allocate(c relayCred) (*allocation, error) {
	sock, err := net.ListenPacket("udp4", "0.0.0.0:0")
	if err != nil {
		return nil, err
	}
	cl, err := turn.NewClient(&turn.ClientConfig{STUNServerAddr: c.Server, TURNServerAddr: c.Server, Conn: sock,
		Username: c.User, Password: c.Pass})
	if err != nil {
		sock.Close()
		return nil, err
	}
	if err := cl.Listen(); err != nil {
		cl.Close()
		sock.Close()
		return nil, err
	}
	relay, err := cl.Allocate()
	if err != nil {
		cl.Close()
		sock.Close()
		return nil, err
	}
	return &allocation{sock: sock, client: cl, relay: relay}, nil
}

// Release deallocates (a Refresh with lifetime 0), as a closed
// PeerConnection does.
func (a *allocation) Release() {
	_ = a.relay.Close()
	a.client.Close()
	_ = a.sock.Close()
}

// Abandon drops the allocation without telling coturn, as a killed
// process or a crashed tab does: only its lifetime ends it.
func (a *allocation) Abandon() {
	_ = a.sock.Close()
	_ = a.relay.Close()
	a.client.Close()
}

func isQuota(err error) bool { return err != nil && strings.Contains(err.Error(), "486") }

// free is how many more allocations coturn grants c's user now. Each one
// it grants is released before it returns.
func free(t testing.TB, c relayCred) int {
	t.Helper()
	var got []*allocation
	defer func() {
		for _, a := range got {
			a.Release()
		}
		// coturn ends a released allocation a second later (lifetime 0 is
		// 1 s), and gives its quota back then.
		time.Sleep(2 * time.Second)
	}()
	for i := 0; i <= userQuota; i++ {
		a, err := allocate(c)
		if isQuota(err) {
			return i
		}
		if err != nil {
			t.Fatalf("allocation %d with %s: %v", i+1, c.User, err)
		}
		got = append(got, a)
	}
	t.Fatalf("SECURE: %d allocations for one user were all granted: user-quota %d is not in force", userQuota+1, userQuota)
	return 0
}

// tempTerminal is a terminal on machine for this test only: each
// connection gets its own, as the CP caps permits per user and resource.
func tempTerminal(t *testing.T, sig *Signal, machine, label string) string {
	t.Helper()
	id := createTerminal(t, sig, machine, label)
	t.Cleanup(func() { sig.Operation(machine, TerminalStop(id)) })
	return id
}

// echo checks that a connection's terminal still answers.
func echo(t *testing.T, term *Terminal, mark string) {
	t.Helper()
	if err := term.Type("echo " + mark + "-ok\r"); err != nil {
		t.Fatalf("%s: %v", mark, err)
	}
	if out, err := term.Expect(mark+"-ok", 20*time.Second); err != nil {
		t.Fatalf("%s: %v %q", mark, err, out)
	}
}

// H1, and the stage-1 control: one user's relay-only connections take
// allocations from one quota, keyed on the user's relay handle; once it is
// used up the next relay-only connection fails cleanly, a freshly minted
// credential of the same user is refused with 486, and another user still
// allocates. Also measured: what an auto (direct) connection holds, and how
// fast a closed connection gives its allocations back.
func TestRelayQuotaPerUser(t *testing.T) {
	setup(t)
	b := aliceFor(t)
	sig := b.Signal()
	m := world.machines["a"]
	n := 0
	type relayed struct {
		c    *Conn
		term *Terminal
	}
	// forced: the browser end gathers relay candidates only, on an auto
	// connection, whose host has no relay of its own.
	openWith := func(transport string, forced bool) (relayed, error) {
		n++
		id := tempTerminal(t, sig, m, fmt.Sprintf("quota-%d", n))
		c, err := sig.Connect(m, id, ConnOpts{Transport: transport, RelayOnly: transport == "relay" || forced})
		if err != nil {
			return relayed{}, err
		}
		term, err := c.OpenTerminal(id, 80, 24)
		if err != nil {
			c.Close()
			return relayed{}, err
		}
		return relayed{c, term}, nil
	}
	open := func(transport string) (relayed, error) { return openWith(transport, false) }
	cred := mintCred(t, b, m, tempTerminal(t, sig, m, "quota-mint"))
	// Polls use credentials of alice's handle minted here: under the relay
	// allowance the CP's TTL is 1 minute (ADR-0006 Appendix C.1), shorter
	// than the polls.
	poll := func() relayCred { return selfMinted(t, cred.Server, handleOf(t, cred.User), 10*time.Minute) }
	// Precondition: alice holds nothing (an earlier run's leftovers expire).
	Eventually(t, refreshLifetime+time.Minute, "alice to hold no allocation", func() bool { return free(t, poll()) == userQuota })

	first, err := open("relay")
	if err != nil {
		t.Fatalf("the first relay-only connection: %v", err)
	}
	echo(t, first.term, "first")
	per := userQuota - free(t, poll())
	urls := 0
	for _, s := range first.c.Created.ICEServers {
		for _, u := range s.URLs {
			if strings.HasPrefix(u, "turn:") || strings.HasPrefix(u, "turns:") {
				urls++
			}
		}
	}
	t.Logf("MEASURE H1: a relay-only connection holds %d allocations (%d relay URLs, turn: and turns: as in production; each end allocates over UDP first, ADR-0015 §7.7)", per, urls)
	if per < 1 || per > userQuota/2 {
		t.Fatalf("a relay-only connection holds %d allocations, want 1 to %d", per, userQuota/2)
	}
	if per > relayPerConnection {
		// M-3 (ADR-0015 §7.7): an error, not a stop, so that the rest still measures.
		t.Errorf("a relay-only connection holds %d allocations, want at most %d: one per end, over UDP when UDP reaches the relay", per, relayPerConnection)
	}

	auto, err := open("auto")
	if err != nil {
		t.Fatalf("an auto connection: %v", err)
	}
	path, _ := auto.c.Path()
	echo(t, auto.term, "auto")
	time.Sleep(5 * time.Second)
	held := userQuota - per - free(t, poll())
	t.Logf("MEASURE H1: an auto connection on the %s path holds %d allocations (the browser end's; the host gets STUN only)", path, held)
	if held != urls {
		t.Fatalf("an auto connection holds %d allocations, want the browser end's %d: the host allocated relays it does not need", held, urls)
	}
	auto.c.Close()
	start := time.Now()
	Eventually(t, refreshLifetime+time.Minute, "the closed connection's allocations to be given back", func() bool {
		return free(t, poll()) == userQuota-per
	})
	t.Logf("MEASURE H2: an auto connection closed by its browser end gave back its %d allocations within %s (each poll takes ~2 s)",
		held, time.Since(start).Round(time.Second))

	// A host with no relay of its own is still reached through the
	// browser's: TURN permissions are per IP, so the browser's relay reaches
	// the host's own address (as behind a symmetric NAT, which the harness
	// does not model; only a host whose UDP is blocked needs relay only).
	forced, err := openWith("auto", true)
	if err != nil {
		t.Fatalf("an auto connection with the browser on relay only: %v", err)
	}
	if p, _ := forced.c.Path(); p != "relay" {
		t.Fatalf("the forced connection's path is %q", p)
	}
	echo(t, forced.term, "forced")
	if held := userQuota - per - free(t, poll()); held != urls {
		t.Fatalf("the forced auto connection holds %d allocations, want the browser end's %d", held, urls)
	}
	forced.c.Close()
	Eventually(t, time.Minute, "the forced connection's allocations to be given back", func() bool {
		return free(t, poll()) == userQuota-per
	})

	// Fill the quota with relay-only connections; the one that does not fit fails.
	conns := []relayed{first}
	var refused error
	for len(conns) <= userQuota && refused == nil {
		start = time.Now()
		r, err := open("relay")
		if err != nil {
			refused = err
			t.Logf("MEASURE H1: relay-only connection %d failed after %s: %v", len(conns)+1, time.Since(start).Round(time.Second), err)
			break
		}
		conns = append(conns, r)
	}
	t.Cleanup(func() {
		for _, r := range conns {
			r.c.Close()
		}
	})
	t.Logf("MEASURE H1: one user's relay-only connections at once: %d (user-quota %d, %d allocations each)", len(conns), userQuota, per)
	if refused == nil {
		t.Fatalf("SECURE: %d relay-only connections of one user were all relayed under user-quota %d", len(conns), userQuota)
	}
	if userQuota%per == 0 && len(conns) != userQuota/per {
		t.Fatalf("%d relay-only connections fitted, want user-quota / %d = %d", len(conns), per, userQuota/per)
	}
	if len(conns) < relayPanes {
		t.Errorf("M-3: one user held %d relay-only connections at once under user-quota %d, want at least %d", len(conns), userQuota, relayPanes)
	}
	// SECURE: the quota is the user's, not the credential's: a credential
	// minted now (another expiry, another username) is refused too.
	fresh := mintCred(t, b, m, tempTerminal(t, sig, m, "quota-fresh"))
	if handleOf(t, fresh.User) != handleOf(t, cred.User) {
		t.Fatalf("SECURE: alice's credentials carry the handles %s and %s", handleOf(t, cred.User), handleOf(t, fresh.User))
	}
	if a, err := allocate(fresh); err == nil {
		a.Release()
		t.Fatalf("SECURE: with alice's quota used up, a credential minted for her (%s) still allocated", fresh.User)
	} else if !isQuota(err) {
		t.Fatalf("SECURE: the over-quota allocation was refused with %v, want 486 (Allocation Quota Reached)", err)
	}
	// SECURE: ... while another user allocates, up to his own quota.
	bb := NewBrowser(t, top)
	bb.Login(bob)
	_, me := bb.Me()
	if me.User.ID == "" || me.User.ID == world.aliceID {
		t.Fatalf("precondition: bob's user ID %q", me.User.ID)
	}
	other := selfMinted(t, cred.Server, cpturn.Handle(os.Getenv("LEM_E2E_TURN_SECRET"), me.User.ID), 10*time.Minute)
	if handleOf(t, other.User) == handleOf(t, cred.User) {
		t.Fatal("SECURE: bob's handle is alice's")
	}
	if got := free(t, other); got != userQuota {
		t.Fatalf("SECURE: with alice at her quota, bob got %d allocations, want %d", got, userQuota)
	}
	// What alice already has keeps working.
	for i, r := range conns {
		select {
		case <-r.c.Dead():
			t.Fatalf("relayed connection %d died while the quota was full", i+1)
		default:
		}
		echo(t, r.term, fmt.Sprintf("still-%d", i+1))
	}
	// Closed cleanly, every allocation comes back at once.
	for _, r := range conns {
		r.c.Close()
	}
	conns = nil
	start = time.Now()
	Eventually(t, refreshLifetime+time.Minute, "alice's allocations to be given back", func() bool { return free(t, poll()) == userQuota })
	t.Logf("MEASURE H2: closed relay-only connections gave back their allocations within %s", time.Since(start).Round(time.Second))
	// ... and the relay works for her again.
	again, err := open("relay")
	if err != nil {
		t.Fatalf("a relay-only connection after the quota came back: %v", err)
	}
	echo(t, again.term, "again")
	again.c.Close()
}

// SECURE (ADR-0015 §8.4, O-11): one user's two relay handles are two
// user-quotas on the pinned coturn. With every allocation of alice's shared
// handle taken, which is what a hostile shared app can do with the
// credentials it harvests from her guest connections, her own handle, the
// one her own connections carry, still has all of user-quota; and the
// reverse. A person holds at most 2 x user-quota.
func TestRelayPoolsApart(t *testing.T) {
	setup(t)
	b := aliceFor(t)
	sig := b.Signal()
	m := world.machines["a"]
	cred := mintCred(t, b, m, tempTerminal(t, sig, m, "pools-mint"))
	secret := os.Getenv("LEM_E2E_TURN_SECRET")
	own, shared := cpturn.Handle(secret, world.aliceID), cpturn.SharedHandle(secret, world.aliceID)
	if handleOf(t, cred.User) != own {
		t.Fatalf("SECURE: alice's own connection carries the handle %s, not her own handle", handleOf(t, cred.User))
	}
	mk := func(h string) relayCred { return selfMinted(t, cred.Server, h, 10*time.Minute) }
	Eventually(t, refreshLifetime+time.Minute, "alice to hold no allocation in either pool", func() bool {
		return free(t, mk(own)) == userQuota && free(t, mk(shared)) == userQuota
	})
	for _, c := range []struct{ name, full, other string }{{"shared", shared, own}, {"own", own, shared}} {
		var held []*allocation
		for len(held) < userQuota {
			a, err := allocate(mk(c.full))
			if err != nil {
				t.Fatalf("allocation %d of alice's %s handle: %v", len(held)+1, c.name, err)
			}
			held = append(held, a)
		}
		if a, err := allocate(mk(c.full)); err == nil {
			a.Release()
			t.Fatalf("SECURE: alice's %s handle allocated past user-quota %d", c.name, userQuota)
		} else if !isQuota(err) {
			t.Fatalf("the over-quota allocation: %v, want 486", err)
		}
		if got := free(t, mk(c.other)); got != userQuota {
			t.Fatalf("SECURE: with alice's %s pool full, her other pool got %d allocations, want %d", c.name, got, userQuota)
		}
		for _, a := range held {
			a.Release()
		}
		time.Sleep(2 * time.Second)
	}
}

// H6: the most one user's harvested credentials can move. One user's 16
// allocations are driven both ways at twice max-bps (client to peer, and
// peer to client); coturn limits each socket and direction to max-bps, so
// an allocation sends at most 2 x max-bps out (to the peer and to the
// client), and the user at most 16 x 2 x max-bps = 20 MB/s.
func TestRelayEgressPerUser(t *testing.T) {
	setup(t)
	b := aliceFor(t)
	sig := b.Signal()
	m := world.machines["a"]
	minted := mintCred(t, b, m, tempTerminal(t, sig, m, "egress-mint"))
	// Alice's handle, on a credential that outlives the wait below (the
	// CP's TTL is 1 minute under the relay allowance).
	cred := selfMinted(t, minted.Server, handleOf(t, minted.User), 20*time.Minute)
	Eventually(t, refreshLifetime+time.Minute, "alice to hold no allocation", func() bool { return free(t, cred) == userQuota })

	// The peer: a plain UDP socket of the probe's own (the run's /24 is an
	// allowed peer range).
	probe, err := net.Dial("udp4", cred.Server)
	if err != nil {
		t.Fatal(err)
	}
	ip := probe.LocalAddr().(*net.UDPAddr).IP
	probe.Close()
	peer, err := net.ListenPacket("udp4", net.JoinHostPort(ip.String(), "0"))
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()

	allocs := make([]*allocation, userQuota)
	for i := range allocs {
		a, err := allocate(cred)
		if err != nil {
			t.Fatalf("allocation %d: %v", i+1, err)
		}
		allocs[i] = a
		defer a.Release()
	}
	const size = 1200
	pkt := make([]byte, size)
	// Permissions: each allocation writes to the peer first.
	for _, a := range allocs {
		if _, err := a.relay.WriteTo(pkt, peer.LocalAddr()); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(time.Second)

	const window = 6 * time.Second
	var (
		counting  atomic.Bool
		toPeer    atomic.Int64 // relay sockets' writes: coturn out to the peer
		toClients atomic.Int64 // client sockets' writes: coturn out to the clients
		wg        sync.WaitGroup
		stop      = make(chan struct{})
		perSec    = 2 * maxBPS / size // packets per second per sender: twice the cap
		interval  = time.Second / time.Duration(perSec/10)
		sendPaced = func(send func()) {
			defer wg.Done()
			tick := time.NewTicker(interval)
			defer tick.Stop()
			for {
				select {
				case <-stop:
					return
				case <-tick.C:
					for i := 0; i < 10; i++ {
						send()
					}
				}
			}
		}
	)
	go func() {
		buf := make([]byte, 2048)
		for {
			k, _, err := peer.ReadFrom(buf)
			if err != nil {
				return
			}
			if counting.Load() {
				toPeer.Add(int64(k))
			}
		}
	}()
	for _, a := range allocs {
		a := a
		go func() {
			buf := make([]byte, 2048)
			for {
				k, _, err := a.relay.ReadFrom(buf)
				if err != nil {
					return
				}
				if counting.Load() {
					toClients.Add(int64(k))
				}
			}
		}()
		wg.Add(2)
		go sendPaced(func() { _, _ = a.relay.WriteTo(pkt, peer.LocalAddr()) })
		relayAddr := a.relay.LocalAddr()
		go sendPaced(func() { _, _ = peer.WriteTo(pkt, relayAddr) })
	}
	time.Sleep(time.Second)
	counting.Store(true)
	time.Sleep(window)
	counting.Store(false)
	close(stop)
	wg.Wait()

	secs := window.Seconds()
	outPeer, outClients := float64(toPeer.Load())/secs, float64(toClients.Load())/secs
	offered := float64(userQuota * 2 * perSec * size)
	t.Logf("MEASURE H6: one user's %d allocations, offered %.1f MB/s in (each socket at 2 x max-bps): coturn sent %.2f MB/s to the peer and %.2f MB/s to the clients, %.2f MB/s out in all (%.2f MB/s per allocation; max-bps %d B/s)",
		userQuota, offered/1e6, outPeer/1e6, outClients/1e6, (outPeer+outClients)/1e6, (outPeer+outClients)/userQuota/1e6, maxBPS)
	if limit := float64(userQuota * 2 * maxBPS); outPeer+outClients > 1.2*limit {
		t.Fatalf("SECURE: one user's allocations sent %.2f MB/s out, over %d x 2 x max-bps = %.1f MB/s", (outPeer+outClients)/1e6, userQuota, limit/1e6)
	}
	if outPeer == 0 || outClients == 0 {
		t.Fatal("precondition: nothing was relayed one way")
	}
}

// H2 (a measurement, LEM_E2E_TURN_ABANDON=1): how long an allocation that
// no one deallocates holds its user's quota: one abandoned before its
// first Refresh, and one abandoned after Refreshes. Also H1's CP restart:
// two relayed connections across a restart of the control plane, and the
// handle a mint after it carries.
func TestRelayAbandoned(t *testing.T) {
	if os.Getenv("LEM_E2E_TURN_ABANDON") == "" {
		t.Skip("a measurement: LEM_E2E_TURN_ABANDON=1 (about 15 minutes)")
	}
	setup(t)
	b := aliceFor(t)
	sig := b.Signal()
	m := world.machines["a"]
	// The terminals made before the CP restart are stopped after it, over
	// the signaling socket opened then (the first one ends with the CP).
	var made []string
	mk := func(label string) string {
		id := createTerminal(t, sig, m, label)
		made = append(made, id)
		return id
	}
	minted := mintCred(t, b, m, mk("abandon-mint"))
	// Polls use credentials of alice's handle minted here: the CP's mint
	// limit would not last the measurement, and its TTL may be 1 minute.
	if h := cpturn.Handle(os.Getenv("LEM_E2E_TURN_SECRET"), world.aliceID); h != handleOf(t, minted.User) {
		t.Fatalf("the CP minted handle %s, Handle gives %s", handleOf(t, minted.User), h)
	}
	cred := func() relayCred {
		return selfMinted(t, minted.Server, handleOf(t, minted.User), 10*time.Minute)
	}
	Eventually(t, refreshLifetime+time.Minute, "alice to hold no allocation", func() bool { return free(t, cred()) == userQuota })

	// The CP restart, with two relayed connections up.
	var terms []*Terminal
	for i := 0; i < 2; i++ {
		id := mk(fmt.Sprintf("restart-%d", i))
		c, err := sig.Connect(m, id, ConnOpts{Transport: "relay", RelayOnly: true})
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		term, err := c.OpenTerminal(id, 80, 24)
		if err != nil {
			t.Fatal(err)
		}
		terms = append(terms, term)
	}
	before := free(t, cred())
	top.Ask(t, "restart control", 2*time.Minute)
	Eventually(t, 2*time.Minute, "the control plane back", func() bool { st, _ := b.Me(); return st == http.StatusOK })
	for i, term := range terms {
		echo(t, term, fmt.Sprintf("after-restart-%d", i))
	}
	after := free(t, cred())
	sig2 := b.Signal()
	t.Cleanup(func() {
		for _, id := range made {
			sig2.Operation(m, TerminalStop(id))
		}
	})
	again := mintCred(t, b, m, tempTerminal(t, sig2, m, "abandon-mint-2"))
	t.Logf("MEASURE H1: across a CP restart, 2 relayed connections kept working; free allocations %d before, %d after; the handle after the restart is %s (before: %s)",
		before, after, handleOf(t, again.User), handleOf(t, minted.User))

	// Three allocations, each under its own username (another expiry, the
	// same handle), abandoned: at once; right after a Refresh coturn granted
	// 600 s; right after one it granted 120 s. coturn's log says when it
	// granted what and when it closed each.
	type abandoned struct {
		what, grant string // the Refresh lifetime to abandon after; "" at once
		cred        relayCred
		a           *allocation
		at, closed  time.Time
	}
	cases := []*abandoned{{what: "before any Refresh"}, {what: "after a Refresh granted 600 s", grant: "lifetime=600"},
		{what: "after a Refresh granted 120 s", grant: "lifetime=120"}}
	for i, c := range cases {
		// Hours: no poll's 10-minute credential can share the username.
		c.cred = selfMinted(t, minted.Server, handleOf(t, minted.User), time.Duration(2+i)*time.Hour)
		a, err := allocate(c.cred)
		if err != nil {
			t.Fatal(err)
		}
		c.a = a
	}
	base := free(t, cred())
	stamp := func(line string) time.Time {
		ts, _ := time.Parse("2006-01-02T15:04:05.000-0700", strings.Fields(line)[0])
		return ts
	}
	// lines are coturn's log lines naming user and containing want.
	lines := func(user, want string) []string {
		var out []string
		for _, l := range strings.Split(top.Log("coturn.log"), "\n") {
			if strings.Contains(l, "<"+user+">") && strings.Contains(l, want) {
				out = append(out, l)
			}
		}
		return out
	}
	start := time.Now()
	for time.Since(start) < 2*maxAllocateLifetime+refreshLifetime+2*time.Minute {
		done := true
		for _, c := range cases {
			refreshed := lines(c.cred.User, "allocation refreshed, ")
			switch {
			case c.at.IsZero() && (c.grant == "" || len(refreshed) > 0 && strings.Contains(refreshed[len(refreshed)-1], c.grant)):
				c.a.Abandon()
				c.at = time.Now()
			case !c.at.IsZero() && c.closed.IsZero():
				if l := lines(c.cred.User, "closed (2nd stage)"); len(l) > 0 {
					c.closed = stamp(l[0])
					t.Logf("MEASURE H2: an allocation abandoned %s was closed by coturn (%s) %s after", c.what,
						l[0][strings.Index(l[0], "reason:"):], c.closed.Sub(c.at).Round(time.Second))
				}
			}
			done = done && !c.closed.IsZero()
		}
		if done {
			break
		}
		time.Sleep(time.Second)
	}
	for _, c := range cases {
		if c.closed.IsZero() {
			t.Logf("MEASURE H2: the allocation abandoned %s was not closed within the measurement", c.what)
		}
		for _, l := range lines(c.cred.User, "allocation ") {
			t.Logf("coturn: %s", l)
		}
	}
	if f := free(t, cred()); f != base+len(cases) {
		t.Logf("MEASURE H2: free allocations %d after the closes, %d before them", f, base)
	}
}

// The pinned coturn is what runs, and it took every line of the template:
// coturn only warns about an option it does not know, so an option renamed
// or removed by a coturn bump would otherwise be silently dropped (ADR-0006
// §3.7).
func TestCoturn(t *testing.T) {
	image := os.Getenv("LEM_E2E_COTURN_IMAGE")
	g := regexp.MustCompile(`^[a-z0-9./-]+:([0-9][0-9.]*)@sha256:[0-9a-f]{64}$`).FindStringSubmatch(image)
	if g == nil {
		t.Fatalf("the coturn image %q is not pinned by version and digest (deploy/pins.env)", image)
	}
	var log string
	Eventually(t, time.Minute, "coturn's log", func() bool {
		log = top.Log("coturn.log")
		return strings.Contains(log, "Coturn Version")
	})
	if !strings.Contains(log, "Coturn Version Coturn-"+g[1]+" ") {
		t.Fatalf("coturn runs %q, the pin file says %s", regexp.MustCompile(`Coturn Version [^\n]*`).FindString(log), g[1])
	}
	for _, line := range strings.Split(log, "\n") {
		if strings.Contains(line, "Bad configuration format") || strings.Contains(line, "CONFIG: Unknown argument") ||
			strings.Contains(line, "CONFIG ERROR") || strings.Contains(line, "option is deprecated") {
			t.Errorf("coturn ignored a line of the template: %s", line)
		}
	}
	// The template's peer policy, past e2e/config/coturn.sh's allowed-peer-ip
	// (the run's 172.30.x/24 only): a public IPv4 peer is permitted and a
	// private one refused. A range that matched every IPv4 peer
	// (denied-peer-ip=::-::ffff:ffff did) left relay-to-relay the only path.
	// The whole policy, IPv6 included, is TestRelayPeerPolicy's (bundle test).
	r, code, err := rawAllocate(selfMinted(t, "turn.test:3478", "coturnpeerszzzzz", time.Minute), "udp", 4, 17)
	if err != nil || code != 0 {
		t.Fatalf("allocate: %d %v", code, err)
	}
	defer r.Release()
	if code, err := r.Permit("1.1.1.1"); err != nil || code != 0 {
		t.Errorf("a relay to the public peer 1.1.1.1 was refused: %d %v", code, err)
	}
	if code, err := r.Permit("10.0.0.1"); err != nil || code != 403 {
		t.Errorf("SECURE: a relay to 10.0.0.1 was not refused: %d %v", code, err)
	}
}
