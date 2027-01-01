// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build e2e

package probe

// This file sorts before probe_test.go so these tests run first, on a coturn
// no earlier test has left allocations on, before alice's connection and
// mint limits are spent.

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

	"github.com/pion/stun/v3"
	"github.com/pion/turn/v4"

	cpturn "github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// deploy/coturn/turnserver.conf, which the harness's coturn runs.
const (
	userQuota = 16
	maxBPS    = 625_000
	// coturn's floor on a Refresh's lifetime (STUN_MIN_ALLOCATE_LIFETIME).
	maxAllocateLifetime = 120 * time.Second
	refreshLifetime     = 600 * time.Second
)

// One allocation per end, so one user holds userQuota / 2 relay-only
// connections, which must be at least relayPanes.
const (
	relayPerConnection = 2
	relayPanes         = 4
)

type relayCred struct{ Server, User, Pass string }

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

func handleOf(t testing.TB, user string) string {
	t.Helper()
	g := regexp.MustCompile(`^\d+:([a-z2-7]{16})$`).FindStringSubmatch(user)
	if g == nil {
		t.Fatalf("username %q is not <expiry>:<relay handle>", user)
	}
	return g[1]
}

// bob has no machine to connect to, so his credential is minted here.
func selfMinted(t testing.TB, server, handle string, ttl time.Duration) relayCred {
	t.Helper()
	secret := os.Getenv("LEM_E2E_TURN_SECRET")
	if secret == "" {
		t.Fatal("precondition: LEM_E2E_TURN_SECRET is not set (e2e/compose.yaml)")
	}
	user := fmt.Sprintf("%d:%s", time.Now().Add(ttl).Unix(), handle)
	return relayCred{Server: server, User: user, Pass: cpturn.Credential(secret, user)}
}

type allocation struct {
	sock   net.PacketConn
	client *turn.Client
	relay  net.PacketConn
}

func allocate(c relayCred) (*allocation, error) {
	return allocateFrom(c, func() (net.PacketConn, error) { return net.ListenPacket("udp4", "0.0.0.0:0") })
}

// allocateFrom allocates from a socket listen gives. The server answers 437 (allocation
// mismatch) where it still holds an allocation on the socket's address and port: one a
// connection of this process had from the same port, which coturn keeps for a second after
// it is released. That port is the system's to give again once it is free, so the socket is
// kept open while another is tried, and the system gives that one another port.
func allocateFrom(c relayCred, listen func() (net.PacketConn, error)) (*allocation, error) {
	var held []net.PacketConn
	defer func() {
		for _, s := range held {
			s.Close()
		}
	}()
	for {
		sock, err := listen()
		if err != nil {
			return nil, err
		}
		a, err := allocateOn(c, sock)
		if err == nil || !a.mismatched() || len(held) >= userQuota {
			if err != nil {
				sock.Close()
				return nil, err
			}
			return a, nil
		}
		held = append(held, sock)
	}
}

// allocateOn allocates on sock. On an error it returns what it has, its client closed, and
// leaves sock to the caller.
func allocateOn(c relayCred, sock net.PacketConn) (*allocation, error) {
	mc := &mismatchConn{PacketConn: sock}
	a := &allocation{sock: mc}
	cl, err := turn.NewClient(&turn.ClientConfig{STUNServerAddr: c.Server, TURNServerAddr: c.Server, Conn: mc,
		Username: c.User, Password: c.Pass})
	if err != nil {
		return a, err
	}
	if err := cl.Listen(); err != nil {
		cl.Close()
		return a, err
	}
	relay, err := cl.Allocate()
	if err != nil {
		cl.Close()
		return a, err
	}
	a.client, a.relay = cl, relay
	return a, nil
}

func (a *allocation) mismatched() bool {
	mc, ok := a.sock.(*mismatchConn)
	return ok && mc.mismatch.Load()
}

// mismatchConn notes an answer of 437, which the TURN client does not pass on: it looks for
// the 401's nonce in it, and says only that the attribute is not found.
type mismatchConn struct {
	net.PacketConn
	mismatch atomic.Bool
}

func (c *mismatchConn) ReadFrom(p []byte) (int, net.Addr, error) {
	n, addr, err := c.PacketConn.ReadFrom(p)
	if err == nil && stun.IsMessage(p[:n]) {
		m := &stun.Message{Raw: append([]byte(nil), p[:n]...)}
		var code stun.ErrorCodeAttribute
		if m.Decode() == nil && code.GetFrom(m) == nil && code.Code == stun.CodeAllocMismatch {
			c.mismatch.Store(true)
		}
	}
	return n, addr, err
}

func (a *allocation) Release() {
	_ = a.relay.Close()
	a.client.Close()
	_ = a.sock.Close()
}

func (a *allocation) Abandon() {
	_ = a.sock.Close()
	_ = a.relay.Close()
	a.client.Close()
}

func isQuota(err error) bool { return err != nil && strings.Contains(err.Error(), "486") }

func free(t testing.TB, c relayCred) int {
	t.Helper()
	var got []*allocation
	defer func() {
		for _, a := range got {
			a.Release()
		}
		// coturn ends a released allocation (lifetime 0 is 1 s) a second later,
		// and only then gives its quota back.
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
	t.Fatalf("%d allocations for one user were all granted: user-quota %d is not in force", userQuota+1, userQuota)
	return 0
}

// The CP caps permits per user and resource, so each connection needs its own.
func tempTerminal(t *testing.T, sig *Signal, machine, label string) string {
	t.Helper()
	id := createTerminal(t, sig, machine, label)
	t.Cleanup(func() { sig.Operation(machine, TerminalStop(id)) })
	return id
}

func echo(t *testing.T, term *Terminal, mark string) {
	t.Helper()
	if err := term.Type("echo " + mark + "-ok\r"); err != nil {
		t.Fatalf("%s: %v", mark, err)
	}
	if out, err := term.Expect(mark+"-ok", 20*time.Second); err != nil {
		t.Fatalf("%s: %v %q", mark, err, out)
	}
}

// A stopped terminal keeps its name, so each run of the test names its own.
var quotaRuns atomic.Int32

func TestRelayQuotaPerUser(t *testing.T) {
	setup(t)
	run := quotaRuns.Add(1)
	b := aliceFor(t)
	sig := b.Signal()
	m := world.machines["a"]
	n := 0
	type relayed struct {
		c    *Conn
		term *Terminal
	}
	openWith := func(transport string, forced bool) (relayed, error) {
		n++
		id := tempTerminal(t, sig, m, fmt.Sprintf("quota-%d-%d", run, n))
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
	cred := mintCred(t, b, m, tempTerminal(t, sig, m, fmt.Sprintf("quota-mint-%d", run)))
	// The CP's TTL under the relay allowance is 1 minute, shorter than the polls.
	poll := func() relayCred { return selfMinted(t, cred.Server, handleOf(t, cred.User), 10*time.Minute) }
	// An earlier run's leftovers expire.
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
	t.Logf("MEASURE: a relay-only connection holds %d allocations (%d relay URLs, turn: and turns: as in production; each end allocates over UDP first)", per, urls)
	if per < 1 || per > userQuota/2 {
		t.Fatalf("a relay-only connection holds %d allocations, want 1 to %d", per, userQuota/2)
	}
	if per > relayPerConnection {
		// Not Fatal, so the rest still measures.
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
	t.Logf("MEASURE: an auto connection on the %s path holds %d allocations (the browser end's; the host gets STUN only)", path, held)
	if held != urls {
		t.Fatalf("an auto connection holds %d allocations, want the browser end's %d: the host allocated relays it does not need", held, urls)
	}
	auto.c.Close()
	start := time.Now()
	Eventually(t, refreshLifetime+time.Minute, "the closed connection's allocations to be given back", func() bool {
		return free(t, poll()) == userQuota-per
	})
	t.Logf("MEASURE: an auto connection closed by its browser end gave back its %d allocations within %s (each poll takes ~2 s)",
		held, time.Since(start).Round(time.Second))

	// TURN permissions are per IP, so the browser's relay reaches the host's own
	// address.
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

	conns := []relayed{first}
	var refused error
	for len(conns) <= userQuota && refused == nil {
		start = time.Now()
		r, err := open("relay")
		if err != nil {
			refused = err
			t.Logf("MEASURE: relay-only connection %d failed after %s: %v", len(conns)+1, time.Since(start).Round(time.Second), err)
			break
		}
		conns = append(conns, r)
	}
	t.Cleanup(func() {
		for _, r := range conns {
			r.c.Close()
		}
	})
	t.Logf("MEASURE: one user's relay-only connections at once: %d (user-quota %d, %d allocations each)", len(conns), userQuota, per)
	if refused == nil {
		t.Fatalf("%d relay-only connections of one user were all relayed under user-quota %d", len(conns), userQuota)
	}
	if userQuota%per == 0 && len(conns) != userQuota/per {
		t.Fatalf("%d relay-only connections fitted, want user-quota / %d = %d", len(conns), per, userQuota/per)
	}
	if len(conns) < relayPanes {
		t.Errorf("one user held %d relay-only connections at once under user-quota %d, want at least %d", len(conns), userQuota, relayPanes)
	}
	fresh := mintCred(t, b, m, tempTerminal(t, sig, m, fmt.Sprintf("quota-fresh-%d", run)))
	if handleOf(t, fresh.User) != handleOf(t, cred.User) {
		t.Fatalf("alice's credentials carry the handles %s and %s", handleOf(t, cred.User), handleOf(t, fresh.User))
	}
	if a, err := allocate(fresh); err == nil {
		a.Release()
		t.Fatalf("with alice's quota used up, a credential minted for her (%s) still allocated", fresh.User)
	} else if !isQuota(err) {
		t.Fatalf("the over-quota allocation was refused with %v, want 486 (Allocation Quota Reached)", err)
	}
	bb := NewBrowser(t, top)
	bb.Login(bob)
	_, me := bb.Me()
	if me.User.ID == "" || me.User.ID == world.aliceID {
		t.Fatalf("precondition: bob's user ID %q", me.User.ID)
	}
	other := selfMinted(t, cred.Server, cpturn.Handle(os.Getenv("LEM_E2E_TURN_SECRET"), me.User.ID), 10*time.Minute)
	if handleOf(t, other.User) == handleOf(t, cred.User) {
		t.Fatal("bob's handle is alice's")
	}
	if got := free(t, other); got != userQuota {
		t.Fatalf("with alice at her quota, bob got %d allocations, want %d", got, userQuota)
	}
	for i, r := range conns {
		select {
		case <-r.c.Dead():
			t.Fatalf("relayed connection %d died while the quota was full", i+1)
		default:
		}
		echo(t, r.term, fmt.Sprintf("still-%d", i+1))
	}
	for _, r := range conns {
		r.c.Close()
	}
	conns = nil
	start = time.Now()
	Eventually(t, refreshLifetime+time.Minute, "alice's allocations to be given back", func() bool { return free(t, poll()) == userQuota })
	t.Logf("MEASURE: closed relay-only connections gave back their allocations within %s", time.Since(start).Round(time.Second))
	again, err := open("relay")
	if err != nil {
		t.Fatalf("a relay-only connection after the quota came back: %v", err)
	}
	echo(t, again.term, "again")
	again.c.Close()
}

// The planted collision: a socket on the port of an allocation coturn still holds, here one
// abandoned. It is answered 437, which is noted; allocate given that port first takes
// another and is granted. Without it, a poll that the system gave the port of a connection
// closed a moment before failed with "attribute not found".
func TestRelayPortStillHeld(t *testing.T) {
	setup(t)
	c := selfMinted(t, "turn.test:3478", "portheldzzzzzzzz", 2*time.Minute)
	a, err := allocate(c)
	if err != nil {
		t.Fatal(err)
	}
	addr := a.sock.LocalAddr().String()
	a.Abandon()
	same := func() (net.PacketConn, error) { return net.ListenPacket("udp4", addr) }
	sock, err := same()
	if err != nil {
		t.Fatal(err)
	}
	b, err := allocateOn(c, sock)
	sock.Close()
	t.Logf("on the port coturn holds: %v", err)
	if err == nil {
		b.Release()
		t.Fatal("an allocation on a port coturn holds was granted: the test plants nothing")
	}
	if !b.mismatched() {
		t.Fatalf("on the port coturn holds: %v, not noted as 437", err)
	}
	first := true
	got, err := allocateFrom(c, func() (net.PacketConn, error) {
		if first {
			first = false
			return same()
		}
		return net.ListenPacket("udp4", "0.0.0.0:0")
	})
	if err != nil {
		t.Fatalf("allocate, given the port coturn holds first: %v", err)
	}
	got.Release()
}

// The same collision for the allocations made without the TURN client.
func TestRelayRawPortStillHeld(t *testing.T) {
	setup(t)
	c := selfMinted(t, "turn.test:3478", "rawportheldzzzzz", 2*time.Minute)
	a, err := allocate(c)
	if err != nil {
		t.Fatal(err)
	}
	port := a.sock.LocalAddr().(*net.UDPAddr).Port
	a.Abandon()
	same := func() (net.Conn, error) {
		return (&net.Dialer{LocalAddr: &net.UDPAddr{Port: port}}).Dial("udp4", c.Server)
	}
	conn, err := same()
	if err != nil {
		t.Fatal(err)
	}
	_, code, err := rawAllocateOn(c, conn, "udp", 4, 17)
	conn.Close()
	if err != nil || code != int(stun.CodeAllocMismatch) {
		t.Fatalf("on the port coturn holds: %d %v, want 437: the test plants nothing", code, err)
	}
	first := true
	r, code, err := rawAllocateFrom(c, func() (net.Conn, error) {
		if first {
			first = false
			return same()
		}
		return net.Dial("udp4", c.Server)
	}, "udp", 4, 17)
	if err != nil || code != 0 {
		t.Fatalf("a raw allocation, given the port coturn holds first: %d %v", code, err)
	}
	r.Release()
}

func TestRelayPoolsApart(t *testing.T) {
	setup(t)
	b := aliceFor(t)
	sig := b.Signal()
	m := world.machines["a"]
	cred := mintCred(t, b, m, tempTerminal(t, sig, m, "pools-mint"))
	secret := os.Getenv("LEM_E2E_TURN_SECRET")
	own, shared := cpturn.Handle(secret, world.aliceID), cpturn.SharedHandle(secret, world.aliceID)
	if handleOf(t, cred.User) != own {
		t.Fatalf("alice's own connection carries the handle %s, not her own handle", handleOf(t, cred.User))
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
			t.Fatalf("alice's %s handle allocated past user-quota %d", c.name, userQuota)
		} else if !isQuota(err) {
			t.Fatalf("the over-quota allocation: %v, want 486", err)
		}
		if got := free(t, mk(c.other)); got != userQuota {
			t.Fatalf("with alice's %s pool full, her other pool got %d allocations, want %d", c.name, got, userQuota)
		}
		for _, a := range held {
			a.Release()
		}
		time.Sleep(2 * time.Second)
	}
}

// coturn limits each socket and direction to max-bps, so a user's 16
// allocations move at most 16 x 2 x max-bps = 20 MB/s.
func TestRelayEgressPerUser(t *testing.T) {
	setup(t)
	b := aliceFor(t)
	sig := b.Signal()
	m := world.machines["a"]
	minted := mintCred(t, b, m, tempTerminal(t, sig, m, "egress-mint"))
	// Outlives the wait below; the CP's TTL is 1 minute under the relay allowance.
	cred := selfMinted(t, minted.Server, handleOf(t, minted.User), 20*time.Minute)
	Eventually(t, refreshLifetime+time.Minute, "alice to hold no allocation", func() bool { return free(t, cred) == userQuota })

	// The run's /24 is an allowed peer range.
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
	// TURN needs a permission: each allocation writes to the peer first.
	for _, a := range allocs {
		if _, err := a.relay.WriteTo(pkt, peer.LocalAddr()); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(time.Second)

	const window = 6 * time.Second
	var (
		counting  atomic.Bool
		toPeer    atomic.Int64
		toClients atomic.Int64
		wg        sync.WaitGroup
		stop      = make(chan struct{})
		perSec    = 2 * maxBPS / size // twice the cap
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
	t.Logf("MEASURE: one user's %d allocations, offered %.1f MB/s in (each socket at 2 x max-bps): coturn sent %.2f MB/s to the peer and %.2f MB/s to the clients, %.2f MB/s out in all (%.2f MB/s per allocation; max-bps %d B/s)",
		userQuota, offered/1e6, outPeer/1e6, outClients/1e6, (outPeer+outClients)/1e6, (outPeer+outClients)/userQuota/1e6, maxBPS)
	if limit := float64(userQuota * 2 * maxBPS); outPeer+outClients > 1.2*limit {
		t.Fatalf("one user's allocations sent %.2f MB/s out, over %d x 2 x max-bps = %.1f MB/s", (outPeer+outClients)/1e6, userQuota, limit/1e6)
	}
	if outPeer == 0 || outClients == 0 {
		t.Fatal("precondition: nothing was relayed one way")
	}
}

func TestRelayAbandoned(t *testing.T) {
	if os.Getenv("LEM_E2E_TURN_ABANDON") == "" {
		t.Skip("a measurement: LEM_E2E_TURN_ABANDON=1 (about 15 minutes)")
	}
	setup(t)
	b := aliceFor(t)
	sig := b.Signal()
	m := world.machines["a"]
	// The first signaling socket ends with the CP.
	var made []string
	mk := func(label string) string {
		id := createTerminal(t, sig, m, label)
		made = append(made, id)
		return id
	}
	minted := mintCred(t, b, m, mk("abandon-mint"))
	// The CP's mint limit would not last the measurement, and its TTL may be 1 minute.
	if h := cpturn.Handle(os.Getenv("LEM_E2E_TURN_SECRET"), world.aliceID); h != handleOf(t, minted.User) {
		t.Fatalf("the CP minted handle %s, Handle gives %s", handleOf(t, minted.User), h)
	}
	cred := func() relayCred {
		return selfMinted(t, minted.Server, handleOf(t, minted.User), 10*time.Minute)
	}
	Eventually(t, refreshLifetime+time.Minute, "alice to hold no allocation", func() bool { return free(t, cred()) == userQuota })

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
	t.Logf("MEASURE: across a CP restart, 2 relayed connections kept working; free allocations %d before, %d after; the handle after the restart is %s (before: %s)",
		before, after, handleOf(t, again.User), handleOf(t, minted.User))

	type abandoned struct {
		what, grant string // "" at once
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
					t.Logf("MEASURE: an allocation abandoned %s was closed by coturn (%s) %s after", c.what,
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
			t.Logf("MEASURE: the allocation abandoned %s was not closed within the measurement", c.what)
		}
		for _, l := range lines(c.cred.User, "allocation ") {
			t.Logf("coturn: %s", l)
		}
	}
	if f := free(t, cred()); f != base+len(cases) {
		t.Logf("MEASURE: free allocations %d after the closes, %d before them", f, base)
	}
}

// Data at the rate Lem sends arrives whole, whatever the client asks coturn meanwhile, and
// data at twice max-bps is held to max-bps. A request before every burst makes one the
// first packet of each of coturn's seconds, which is when it sets its counters back.
func TestRelayBandwidth(t *testing.T) {
	const (
		size  = 1000
		burst = 100 * time.Millisecond
		secs  = 10
	)
	run := func(t *testing.T, rate int) (sent, got int) {
		r, code, err := rawAllocate(selfMinted(t, "turn.test:3478", "bandwidthzzzzzzz", time.Minute), "udp", 4, 17)
		if err != nil || code != 0 {
			t.Fatalf("allocate: %d %v", code, err)
		}
		defer r.Release()
		ip := r.conn.LocalAddr().(*net.UDPAddr).IP
		peer, err := net.ListenUDP("udp4", &net.UDPAddr{IP: ip})
		if err != nil {
			t.Fatal(err)
		}
		defer peer.Close()
		relay := &net.UDPAddr{IP: r.Relayed, Port: r.RelayedPort}
		pkt := make([]byte, size)
		for next, end := time.Now(), time.Now().Add(secs*time.Second); next.Before(end); {
			if code, err := r.Permit(ip.String()); err != nil || code != 0 {
				t.Fatalf("CreatePermission: %d %v", code, err)
			}
			for range rate / size / int(time.Second/burst) {
				if _, err := peer.WriteToUDP(pkt, relay); err != nil {
					t.Fatal(err)
				}
				sent += size
			}
			next = next.Add(burst)
			for wait := time.Until(next); wait > 0; wait = time.Until(next) {
				if b, _, err := r.Recv(wait); err == nil {
					got += len(b)
				}
			}
		}
		t.Logf("%d bytes a second sent, %d arrived", sent/secs, got/secs)
		return sent, got
	}
	t.Run("under max-bps", func(t *testing.T) {
		if sent, got := run(t, session.RelayRate); got < sent*99/100 {
			t.Errorf("%d of %d bytes arrived", got, sent)
		}
	})
	t.Run("over max-bps", func(t *testing.T) {
		// The run's ends are no whole seconds of coturn's: a tenth either way, and more
		// below, where a busy machine loses some of what is sent.
		if _, got := run(t, 2*maxBPS); got < secs*maxBPS*8/10 || got > secs*maxBPS*11/10 {
			t.Errorf("%d bytes a second arrived, want max-bps, %d", got/secs, maxBPS)
		}
	})
}

// coturn's relay threads each count their seconds from where in one they began
// (e2e/config/coturn-edge.sh). Data under max-bps arrives whole where that was a second's edge.
// Begun in its middle shows that nothing else about that relay loses any.
func TestRelaySecond(t *testing.T) {
	const (
		size  = 1000
		rate  = 560_000 // RelayRate as it is on the wire, with headers and acks
		burst = 25 * time.Millisecond
		secs  = 10
	)
	for _, began := range []int{0, 500} {
		t.Run(fmt.Sprintf("%d ms", began), func(t *testing.T) {
			top.Ask(t, fmt.Sprintf("coturn-edge %d", began), time.Minute)
			r, code, err := rawAllocate(selfMinted(t, fmt.Sprintf("turn.test:%d", 3000+began), "secondzzzzzzzzzz", time.Minute), "udp", 4, 17)
			if err != nil || code != 0 {
				t.Fatalf("allocate: %d %v", code, err)
			}
			defer r.Release()
			ip := r.conn.LocalAddr().(*net.UDPAddr).IP
			peer, err := net.ListenUDP("udp4", &net.UDPAddr{IP: ip})
			if err != nil {
				t.Fatal(err)
			}
			defer peer.Close()
			if code, err := r.Permit(ip.String()); err != nil || code != 0 {
				t.Fatalf("CreatePermission: %d %v", code, err)
			}
			relay := &net.UDPAddr{IP: r.Relayed, Port: r.RelayedPort}
			pkt := make([]byte, size)
			var sent, got int
			for next, end := time.Now(), time.Now().Add(secs*time.Second); next.Before(end); {
				for range rate / size / int(time.Second/burst) {
					if _, err := peer.WriteToUDP(pkt, relay); err != nil {
						t.Fatal(err)
					}
					sent += size
				}
				next = next.Add(burst)
				for wait := time.Until(next); wait > 0; wait = time.Until(next) {
					if b, _, err := r.Recv(wait); err == nil {
						got += len(b)
					}
				}
			}
			t.Logf("%d bytes a second sent, %d arrived", sent/secs, got/secs)
			if got < sent*99/100 {
				t.Errorf("%d of %d bytes arrived", got, sent)
			}
		})
	}
}

// coturn only warns about an unknown option, so one renamed or removed by a
// bump would be silently dropped.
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
	// A range that matched every IPv4 peer (denied-peer-ip=::-::ffff:ffff did)
	// left relay-to-relay the only path.
	r, code, err := rawAllocate(selfMinted(t, "turn.test:3478", "coturnpeerszzzzz", time.Minute), "udp", 4, 17)
	if err != nil || code != 0 {
		t.Fatalf("allocate: %d %v", code, err)
	}
	defer r.Release()
	if code, err := r.Permit("1.1.1.1"); err != nil || code != 0 {
		t.Errorf("a relay to the public peer 1.1.1.1 was refused: %d %v", code, err)
	}
	if code, err := r.Permit("10.0.0.1"); err != nil || code != 403 {
		t.Errorf("a relay to 10.0.0.1 was not refused: %d %v", code, err)
	}
}
