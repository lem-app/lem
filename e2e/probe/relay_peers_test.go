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

// Whom the relay reaches: the shipped template's peer policy, asked one
// CreatePermission at a time, and the host firewall's rule that keeps the
// relay off its own host (deploy/host/nftables.nft.template). coturn
// decides a CreatePermission on the peer address alone, before anything is
// sent, so a public peer is answered "permitted" on an internal network with
// no route to it: TestRelayPeerPolicy proves the policy, not that packets
// would arrive. TestRelayOwnHost does send, to listeners of its own.
//
// The requests are built by hand (pion/stun) rather than through pion/turn:
// pion/turn allocates IPv4 relays only, and sends an IPv4-mapped address
// (::ffff:a.b.c.d) as IPv4, which is exactly the encoding the template
// denies separately.

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pion/stun/v3"
)

// peerClass is one class of peer address and what the template does with it.
type peerClass struct {
	name   string
	permit bool
	addrs  []string
}

// peerClasses, by subtest name. scripts/bundle-test.sh plants the removal of
// each class's denied-peer-ip line and requires its subtest to fail; the
// classes coturn refuses by itself (its rows there say which) are instead
// shown still refused with their lines removed.
var peerClasses = []peerClass{
	// Public addresses, a few on each side of every denied IPv4 range.
	{name: "public-ipv4", permit: true, addrs: []string{"1.1.1.1", "8.8.8.8", "9.255.255.255", "11.0.0.0",
		"100.63.255.255", "100.128.0.0", "126.255.255.255", "128.0.0.0", "169.253.255.255", "169.255.0.0",
		"172.15.255.255", "172.32.0.0", "192.0.1.0", "192.167.255.255", "192.169.0.0", "198.17.255.255",
		"198.20.0.0", "203.0.112.255", "223.255.255.255"}},
	{name: "public-ipv6", permit: true, addrs: []string{"2606:4700:4700::1111", "2001:200::1", "2a00:1450:4001::1",
		"2001:db9::1", "2003::1", "3ffe:ffff::1", "3fff:1000::1", "5eff:ffff::1", "5f01::1"}},

	{name: "this-network", addrs: []string{"0.0.0.1", "0.255.255.255"}},
	{name: "rfc1918-10", addrs: []string{"10.0.0.1", "10.255.255.255"}},
	{name: "cgnat", addrs: []string{"100.64.0.0", "100.127.255.255"}},
	{name: "loopback", addrs: []string{"127.0.0.1", "127.255.255.254"}},
	{name: "link-local-metadata", addrs: []string{"169.254.169.254", "169.254.0.1"}},
	{name: "rfc1918-172", addrs: []string{"172.16.0.0", "172.31.255.255"}},
	{name: "ietf-192-0-0", addrs: []string{"192.0.0.8"}},
	{name: "test-net-1", addrs: []string{"192.0.2.1"}},
	{name: "6to4-relay-anycast", addrs: []string{"192.88.99.1"}},
	{name: "rfc1918-192", addrs: []string{"192.168.0.1", "192.168.255.255"}},
	{name: "benchmarking", addrs: []string{"198.18.0.1", "198.19.255.255"}},
	{name: "test-net-2", addrs: []string{"198.51.100.1"}},
	{name: "test-net-3", addrs: []string{"203.0.113.1"}},
	{name: "multicast-reserved", addrs: []string{"224.0.0.1", "240.0.0.1", "255.255.255.255"}},

	{name: "ipv6-unspecified", addrs: []string{"::"}},
	{name: "ipv6-loopback", addrs: []string{"::1"}},
	// The embedded IPv4 is public: only the IPv6 range's own line refuses it
	// (coturn also checks an embedded IPv4 against the IPv4 lines).
	{name: "ipv4-compatible", addrs: []string{"::1.1.1.1", "::8.8.8.8"}},
	{name: "ipv4-mapped", addrs: []string{"::ffff:1.1.1.1", "::ffff:8.8.8.8"}},
	// ::ffff:0:a.b.c.d, which coturn does not reduce to IPv4.
	{name: "ipv4-translated", addrs: []string{"::ffff:0:101:101", "::ffff:0:ffff:ffff"}},
	{name: "nat64", addrs: []string{"64:ff9b::1.1.1.1"}},
	{name: "nat64-local", addrs: []string{"64:ff9b:1::1"}},
	{name: "discard-only", addrs: []string{"100::1"}},
	{name: "ietf-2001-23", addrs: []string{"2001::1", "2001:1ff:ffff::1"}},
	{name: "documentation-v6", addrs: []string{"2001:db8::1"}},
	{name: "6to4", addrs: []string{"2002:101:101::1"}},
	{name: "documentation-3fff", addrs: []string{"3fff::1", "3fff:fff:ffff::1"}},
	{name: "srv6-sids", addrs: []string{"5f00::1", "5f00:ffff::1"}},
	{name: "unique-local", addrs: []string{"fc00::1", "fd00::1"}},
	{name: "link-local-v6", addrs: []string{"fe80::1"}},
	{name: "site-local", addrs: []string{"fec0::1"}},
	{name: "multicast-v6", addrs: []string{"ff02::1"}},
}

// TestRelayPeerPolicy: a coturn of the pinned image from the shipped
// template, with only its CHANGE lines filled in, an IPv4 and an IPv6
// relay address, and no allowed-peer-ip (deploy/test/peers.yaml,
// scripts/bundle-test.sh): public peers are permitted, every class the
// template denies is refused (403), whichever family it is, and no TCP
// allocation is granted.
func TestRelayPeerPolicy(t *testing.T) {
	server := os.Getenv("LEM_E2E_PEER_TURN")
	if server == "" {
		t.Skip("needs the template's own coturn (LEM_E2E_PEER_TURN, scripts/bundle-test.sh)")
	}
	c := selfMinted(t, server, "peerpolicyzzzzzz", 5*time.Minute)
	relays := map[int]*rawRelay{}
	for _, fam := range []int{4, 6} {
		r, code, err := rawAllocate(c, "udp", fam, 17)
		if err != nil || code != 0 {
			t.Fatalf("an IPv%d allocation: %d %v", fam, code, err)
		}
		defer r.Release()
		relays[fam] = r
	}
	for _, pc := range peerClasses {
		t.Run(pc.name, func(t *testing.T) {
			for _, a := range pc.addrs {
				fam := 4
				if strings.Contains(a, ":") {
					fam = 6
				}
				code, err := relays[fam].Permit(a)
				switch {
				case err != nil:
					t.Errorf("CreatePermission %s: %v", a, err)
				case pc.permit && code != 0:
					t.Errorf("a relay to the public peer %s was refused: %d", a, code)
				case !pc.permit && code != 403:
					t.Errorf("SECURE: a relay to %s (%s) was not refused: %d, want 403", a, pc.name, code)
				}
			}
		})
	}
	// RFC 6062 TCP relaying, asked for over TCP as it must be: without
	// no-tcp-relay coturn would open TCP connections from the relay's
	// address to any public address (and, past the implicit allowance of
	// external-ip, to the host's own services).
	t.Run("no-tcp-relay", func(t *testing.T) {
		r, code, err := rawAllocate(c, "tcp", 4, 6)
		if r != nil {
			r.Release()
		}
		if err != nil {
			t.Fatalf("Allocate over TCP: %v", err)
		}
		if code != 442 {
			t.Fatalf("SECURE: a TCP allocation was answered %d, want 442 (no-tcp-relay)", code)
		}
	})
}

// TestRelayOwnHost: the relay never reaches its own host except another
// allocation's relay port. coturn allows external-ip's private part
// implicitly, and maps a peer equal to its public part to it; on a host
// without NAT its own address is a public peer. So only the host firewall
// (deploy/host/nftables.nft.template, the output rules for coturn's uid)
// stands between a credential and every UDP listener on the host. This runs
// in coturn's own network namespace (deploy/test/peers.yaml, probe-own),
// with the template's firewall loaded there, and listens on its own UDP
// ports: a datagram relayed to the host on any of them, or to coturn's
// STUN port, must never arrive, and relay-to-relay must still deliver.
func TestRelayOwnHost(t *testing.T) {
	server := os.Getenv("LEM_E2E_OWN_TURN")
	if server == "" {
		t.Skip("needs coturn's own network namespace (LEM_E2E_OWN_TURN, scripts/bundle-test.sh)")
	}
	priv, pub, v6 := os.Getenv("LEM_E2E_OWN_V4"), os.Getenv("LEM_E2E_OWN_PUB"), os.Getenv("LEM_E2E_OWN_V6")
	if priv == "" || pub == "" || v6 == "" {
		t.Fatal("precondition: LEM_E2E_OWN_V4, LEM_E2E_OWN_PUB and LEM_E2E_OWN_V6 (deploy/test/peers.yaml)")
	}
	c := selfMinted(t, server, "peerownhostzzzzz", 5*time.Minute)
	// The host's other listeners: an arbitrary port and the warning
	// listener's (9201), on each of its addresses.
	got := make(chan string, 64)
	for _, a := range []string{priv, v6} {
		for _, port := range []int{40000, 9201} {
			l, err := net.ListenPacket("udp", net.JoinHostPort(a, strconv.Itoa(port)))
			if err != nil {
				t.Fatalf("listen on %s:%d: %v", a, port, err)
			}
			defer l.Close()
			go func() {
				buf := make([]byte, 1500)
				for {
					n, from, err := l.ReadFrom(buf)
					if err != nil {
						return
					}
					got <- fmt.Sprintf("%q from %s to %s", buf[:n], from, l.LocalAddr())
				}
			}()
		}
	}
	alloc := func(fam int) *rawRelay {
		r, code, err := rawAllocate(c, "udp", fam, 17)
		if err != nil || code != 0 {
			t.Fatalf("an IPv%d allocation: %d %v", fam, code, err)
		}
		t.Cleanup(r.Release)
		return r
	}
	a4, b4, a6, b6 := alloc(4), alloc(4), alloc(6), alloc(6)
	for _, p := range []struct {
		r    *rawRelay
		addr string
	}{{a4, priv}, {a4, pub}, {b4, pub}, {a6, v6}, {b6, v6}} {
		// Granted: the private part by coturn's implicit allowance, the
		// public part mapped to it, the IPv6 address as a public peer.
		if code, err := p.r.Permit(p.addr); err != nil || code != 0 {
			t.Fatalf("a permission to the host's own %s: %d %v (the test's premise: coturn allows it)", p.addr, code, err)
		}
	}
	own := func(t *testing.T, r *rawRelay, host string) {
		for _, port := range []int{40000, 9201} {
			if err := r.Send(host, port, []byte("lem-own-"+strconv.Itoa(port))); err != nil {
				t.Fatal(err)
			}
		}
		// coturn's own STUN port: a Binding request it would answer, back
		// through the relay as a Data indication.
		bind, _ := stun.Build(stun.TransactionID, stun.BindingRequest)
		if err := r.Send(host, 3478, bind.Raw); err != nil {
			t.Fatal(err)
		}
		deadline := time.After(2 * time.Second)
		for {
			select {
			case m := <-got:
				t.Errorf("SECURE: the relay reached a listener on its own host: %s", m)
			case <-deadline:
				if d, from, err := r.Recv(500 * time.Millisecond); err == nil {
					t.Errorf("SECURE: the relay reached its own host's STUN port: %d bytes back from %s", len(d), from)
				}
				return
			}
		}
	}
	t.Run("own-private-v4", func(t *testing.T) { own(t, a4, priv) })
	t.Run("own-public-v4", func(t *testing.T) { own(t, a4, pub) })
	t.Run("own-v6", func(t *testing.T) { own(t, a6, v6) })
	r2r := func(t *testing.T, from, to *rawRelay) {
		host, port := to.Relayed.String(), to.RelayedPort
		if err := from.Send(host, port, []byte("lem-relay-to-relay")); err != nil {
			t.Fatal(err)
		}
		d, _, err := to.Recv(3 * time.Second)
		if err != nil || !bytes.Equal(d, []byte("lem-relay-to-relay")) {
			t.Fatalf("relay to relay (%s:%d) did not deliver: %q %v", host, port, d, err)
		}
	}
	t.Run("relay-to-relay-v4", func(t *testing.T) { r2r(t, a4, b4) })
	t.Run("relay-to-relay-v6", func(t *testing.T) { r2r(t, a6, b6) })
}

// rawRelay is one TURN allocation made with hand-built requests.
type rawRelay struct {
	conn         net.Conn
	stream       bool // TCP: messages are framed by their length
	user, pass   string
	realm, nonce string
	Relayed      net.IP
	RelayedPort  int
	inbox        []*stun.Message // Data indications read while waiting for a response
}

// rawAllocate allocates a relay of family 4 or 6 and transport 17 (UDP) or
// 6 (TCP), over network "udp" or "tcp", with c's credential. A refusal is
// its error code with a nil error; the relay is nil then.
func rawAllocate(c relayCred, network string, family int, transport byte) (*rawRelay, int, error) {
	conn, err := net.Dial(network+"4", c.Server)
	if err != nil {
		return nil, 0, err
	}
	r := &rawRelay{conn: conn, stream: network == "tcp", user: c.User, pass: c.Pass}
	fam := byte(0x01)
	if family == 6 {
		fam = 0x02
	}
	attrs := []stun.Setter{
		stun.RawAttribute{Type: stun.AttrRequestedTransport, Value: []byte{transport, 0, 0, 0}},
		stun.RawAttribute{Type: stun.AttrRequestedAddressFamily, Value: []byte{fam, 0, 0, 0}},
	}
	m, err := r.do(stun.MethodAllocate, attrs...)
	if err == nil && errCode(m) == 401 {
		var realm stun.Realm
		var nonce stun.Nonce
		if err := realm.GetFrom(m); err != nil {
			conn.Close()
			return nil, 0, fmt.Errorf("401 without a realm: %w", err)
		}
		if err := nonce.GetFrom(m); err != nil {
			conn.Close()
			return nil, 0, fmt.Errorf("401 without a nonce: %w", err)
		}
		r.realm, r.nonce = realm.String(), nonce.String()
		m, err = r.do(stun.MethodAllocate, attrs...)
	}
	if err != nil {
		conn.Close()
		return nil, 0, err
	}
	if code := errCode(m); code != 0 {
		conn.Close()
		return nil, code, nil
	}
	var relayed stun.XORMappedAddress
	if err := relayed.GetFromAs(m, stun.AttrXORRelayedAddress); err != nil {
		conn.Close()
		return nil, 0, fmt.Errorf("Allocate: no relayed address: %w", err)
	}
	if (relayed.IP.To4() != nil) != (family == 4) {
		conn.Close()
		return nil, 0, fmt.Errorf("asked for an IPv%d relay, got %s", family, relayed.IP)
	}
	r.Relayed, r.RelayedPort = relayed.IP, relayed.Port
	return r, 0, nil
}

// Permit asks for a permission to addr, sent in the family it is written
// in: 0 when granted, else the error code.
func (r *rawRelay) Permit(addr string) (int, error) {
	p, err := newXORPeer(addr, 9)
	if err != nil {
		return 0, err
	}
	m, err := r.do(stun.MethodCreatePermission, p)
	if err != nil {
		return 0, err
	}
	return errCode(m), nil
}

// Send relays data to addr:port (a Send indication: coturn answers none).
func (r *rawRelay) Send(addr string, port int, data []byte) error {
	p, err := newXORPeer(addr, port)
	if err != nil {
		return err
	}
	m, err := stun.Build(stun.TransactionID, stun.NewType(stun.MethodSend, stun.ClassIndication), p,
		stun.RawAttribute{Type: stun.AttrData, Value: data})
	if err != nil {
		return err
	}
	return r.write(m.Raw)
}

// Recv is the next datagram relayed to this allocation (a Data
// indication): its data and the peer it came from.
func (r *rawRelay) Recv(timeout time.Duration) ([]byte, string, error) {
	var m *stun.Message
	if len(r.inbox) > 0 {
		m, r.inbox = r.inbox[0], r.inbox[1:]
	} else {
		_ = r.conn.SetReadDeadline(time.Now().Add(timeout))
		for m == nil {
			raw, err := r.read()
			if err != nil {
				return nil, "", err
			}
			msg := &stun.Message{Raw: raw}
			if msg.Decode() == nil && msg.Type == stun.NewType(stun.MethodData, stun.ClassIndication) {
				m = msg
			}
		}
	}
	d, err := m.Get(stun.AttrData)
	if err != nil {
		return nil, "", err
	}
	var from stun.XORMappedAddress
	_ = from.GetFromAs(m, stun.AttrXORPeerAddress)
	return d, from.String(), nil
}

// Release ends the allocation (a Refresh with lifetime 0).
func (r *rawRelay) Release() {
	_, _ = r.do(stun.MethodRefresh, stun.RawAttribute{Type: stun.AttrLifetime, Value: []byte{0, 0, 0, 0}})
	r.conn.Close()
}

func (r *rawRelay) write(b []byte) error {
	_, err := r.conn.Write(b)
	return err
}

// read is one STUN message: a datagram, or one length-framed message on TCP.
func (r *rawRelay) read() ([]byte, error) {
	if !r.stream {
		buf := make([]byte, 1500)
		n, err := r.conn.Read(buf)
		return buf[:n], err
	}
	hdr := make([]byte, 20)
	if _, err := io.ReadFull(r.conn, hdr); err != nil {
		return nil, err
	}
	body := make([]byte, binary.BigEndian.Uint16(hdr[2:4]))
	if _, err := io.ReadFull(r.conn, body); err != nil {
		return nil, err
	}
	return append(hdr, body...), nil
}

// do sends one request, authenticated once the realm and nonce are known,
// and returns the response to it (UDP: sent up to 4 times). Data
// indications read meanwhile are kept for Recv.
func (r *rawRelay) do(method stun.Method, attrs ...stun.Setter) (*stun.Message, error) {
	setters := append([]stun.Setter{stun.TransactionID, stun.NewType(method, stun.ClassRequest)}, attrs...)
	if r.nonce != "" {
		setters = append(setters, stun.NewUsername(r.user), stun.NewRealm(r.realm), stun.NewNonce(r.nonce),
			stun.NewLongTermIntegrity(r.user, r.realm, r.pass))
	}
	req, err := stun.Build(setters...)
	if err != nil {
		return nil, err
	}
	tries := 4
	if r.stream {
		tries = 1
	}
	for try := 0; try < tries; try++ {
		if err := r.write(req.Raw); err != nil {
			return nil, err
		}
		_ = r.conn.SetReadDeadline(time.Now().Add(2 * time.Second * time.Duration(5-tries)))
		for {
			raw, err := r.read()
			if err != nil {
				break // a timeout: send again
			}
			resp := &stun.Message{Raw: raw}
			if resp.Decode() != nil {
				continue
			}
			if resp.Type == stun.NewType(stun.MethodData, stun.ClassIndication) {
				r.inbox = append(r.inbox, resp)
				continue
			}
			if resp.TransactionID != req.TransactionID {
				continue
			}
			return resp, nil
		}
	}
	return nil, fmt.Errorf("%s: no answer from %s", method, r.conn.RemoteAddr())
}

// errCode is a response's error code, 0 for a success response.
func errCode(m *stun.Message) int {
	if m.Type.Class != stun.ClassErrorResponse {
		return 0
	}
	var ec stun.ErrorCodeAttribute
	if ec.GetFrom(m) != nil {
		return -1
	}
	return int(ec.Code)
}

// xorPeer is an XOR-PEER-ADDRESS, IPv6 when v6 even for an IPv4-mapped
// address, which pion's XORMappedAddress would send as IPv4.
type xorPeer struct {
	ip   net.IP
	v6   bool
	port int
}

// newXORPeer is addr:port, in the family addr is written in.
func newXORPeer(addr string, port int) (xorPeer, error) {
	ip := net.ParseIP(addr)
	if ip == nil {
		return xorPeer{}, fmt.Errorf("%q is not an address", addr)
	}
	return xorPeer{ip: ip, v6: strings.Contains(addr, ":"), port: port}, nil
}

func (p xorPeer) AddTo(m *stun.Message) error {
	ip, fam := p.ip.To4(), byte(0x01)
	if p.v6 {
		ip, fam = p.ip.To16(), 0x02
	}
	if ip == nil {
		return fmt.Errorf("%s is not an IPv4 address", p.ip)
	}
	v := make([]byte, 4+len(ip))
	v[1] = fam
	binary.BigEndian.PutUint16(v[2:4], uint16(p.port)^0x2112) //nolint:gosec // a port
	key := make([]byte, 16)
	binary.BigEndian.PutUint32(key[0:4], 0x2112A442)
	copy(key[4:], m.TransactionID[:])
	for i := range ip {
		v[4+i] = ip[i] ^ key[i]
	}
	m.Add(stun.AttrXORPeerAddress, v)
	return nil
}
