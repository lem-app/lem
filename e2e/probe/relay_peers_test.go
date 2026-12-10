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
// CreatePermission at a time. coturn decides a CreatePermission on the peer
// address alone, before anything is sent, so a public peer is answered
// "permitted" on an internal network with no route to it: these tests prove
// the policy, not that packets would arrive.
//
// The requests are built by hand (pion/stun) rather than through pion/turn:
// pion/turn allocates IPv4 relays only, and sends an IPv4-mapped address
// (::ffff:a.b.c.d) as IPv4, which is exactly the encoding the template
// denies separately.

import (
	"encoding/binary"
	"fmt"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/pion/stun/v3"
)

// peerClass is one class of peer address and what the template does with it.
type peerClass struct {
	name   string
	permit bool
	// native: coturn 4.19.2 refuses it whatever denied-peer-ip says
	// (good_peer_addr's own checks), so no plant of the template can open it.
	native bool
	addrs  []string
}

// peerClasses, by subtest name; scripts/bundle-test.sh plants the removal of
// each non-native class's denied-peer-ip line and expects its subtest to fail.
var peerClasses = []peerClass{
	// Public addresses, a few on each side of every denied IPv4 range.
	{name: "public-ipv4", permit: true, addrs: []string{"1.1.1.1", "8.8.8.8", "9.255.255.255", "11.0.0.0",
		"100.63.255.255", "100.128.0.0", "126.255.255.255", "128.0.0.0", "169.253.255.255", "169.255.0.0",
		"172.15.255.255", "172.32.0.0", "192.0.1.0", "192.167.255.255", "192.169.0.0", "198.17.255.255",
		"198.20.0.0", "203.0.112.255", "223.255.255.255"}},
	{name: "public-ipv6", permit: true, addrs: []string{"2606:4700:4700::1111", "2001:200::1", "2a00:1450:4001::1",
		"2001:db9::1", "2003::1"}},

	{name: "this-network", native: true, addrs: []string{"0.0.0.1", "0.255.255.255"}},
	{name: "rfc1918-10", addrs: []string{"10.0.0.1", "10.255.255.255"}},
	{name: "cgnat", addrs: []string{"100.64.0.0", "100.127.255.255"}},
	{name: "loopback", native: true, addrs: []string{"127.0.0.1", "127.255.255.254"}},
	{name: "link-local-metadata", native: true, addrs: []string{"169.254.169.254", "169.254.0.1"}},
	{name: "rfc1918-172", addrs: []string{"172.16.0.0", "172.31.255.255"}},
	{name: "ietf-192-0-0", addrs: []string{"192.0.0.8"}},
	{name: "test-net-1", addrs: []string{"192.0.2.1"}},
	{name: "6to4-relay-anycast", addrs: []string{"192.88.99.1"}},
	{name: "rfc1918-192", addrs: []string{"192.168.0.1", "192.168.255.255"}},
	{name: "benchmarking", addrs: []string{"198.18.0.1", "198.19.255.255"}},
	{name: "test-net-2", addrs: []string{"198.51.100.1"}},
	{name: "test-net-3", addrs: []string{"203.0.113.1"}},
	{name: "multicast-reserved", native: true, addrs: []string{"224.0.0.1", "240.0.0.1", "255.255.255.255"}},

	{name: "ipv6-unspecified", native: true, addrs: []string{"::"}},
	{name: "ipv6-loopback", native: true, addrs: []string{"::1"}},
	// The embedded IPv4 is public: only the IPv6 range's own line refuses it
	// (coturn also checks an embedded IPv4 against the IPv4 lines).
	{name: "ipv4-compatible", addrs: []string{"::1.1.1.1", "::8.8.8.8"}},
	{name: "ipv4-mapped", addrs: []string{"::ffff:1.1.1.1", "::ffff:8.8.8.8"}},
	{name: "nat64", addrs: []string{"64:ff9b::1.1.1.1"}},
	{name: "nat64-local", addrs: []string{"64:ff9b:1::1"}},
	{name: "discard-only", addrs: []string{"100::1"}},
	{name: "ietf-2001-23", addrs: []string{"2001::1", "2001:1ff:ffff::1"}},
	{name: "documentation-v6", addrs: []string{"2001:db8::1"}},
	{name: "6to4", addrs: []string{"2002:101:101::1"}},
	{name: "unique-local", native: true, addrs: []string{"fc00::1", "fd00::1"}},
	{name: "link-local-v6", native: true, addrs: []string{"fe80::1"}},
	{name: "site-local", native: true, addrs: []string{"fec0::1"}},
	{name: "multicast-v6", native: true, addrs: []string{"ff02::1"}},
}

// TestRelayPeerPolicy: a coturn of the pinned image from the shipped
// template, with only its CHANGE lines filled in, an IPv4 and an IPv6
// relay address, and no allowed-peer-ip at all (deploy/test/peers.yaml,
// scripts/bundle-test.sh): public peers are permitted, every class the
// template denies is refused (403), whichever family it is.
func TestRelayPeerPolicy(t *testing.T) {
	server := os.Getenv("LEM_E2E_PEER_TURN")
	if server == "" {
		t.Skip("needs the template's own coturn (LEM_E2E_PEER_TURN, scripts/bundle-test.sh)")
	}
	c := selfMinted(t, server, "peerpolicyzzzzzz", 5*time.Minute)
	relays := map[int]*rawRelay{}
	for _, fam := range []int{4, 6} {
		r, err := rawAllocate(c, fam)
		if err != nil {
			t.Fatalf("an IPv%d allocation: %v", fam, err)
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
}

// rawRelay is one TURN allocation made with hand-built requests.
type rawRelay struct {
	conn         net.Conn
	user, pass   string
	realm, nonce string
	Relayed      net.IP
}

// rawAllocate allocates a UDP relay of family 4 or 6 with c's credential.
func rawAllocate(c relayCred, family int) (*rawRelay, error) {
	conn, err := net.Dial("udp4", c.Server)
	if err != nil {
		return nil, err
	}
	r := &rawRelay{conn: conn, user: c.User, pass: c.Pass}
	fam := byte(0x01)
	if family == 6 {
		fam = 0x02
	}
	attrs := []stun.Setter{
		stun.RawAttribute{Type: stun.AttrRequestedTransport, Value: []byte{17, 0, 0, 0}},
		stun.RawAttribute{Type: stun.AttrRequestedAddressFamily, Value: []byte{fam, 0, 0, 0}},
	}
	m, err := r.do(stun.MethodAllocate, attrs...)
	if err == nil && errCode(m) == 401 {
		var realm stun.Realm
		var nonce stun.Nonce
		if err := realm.GetFrom(m); err != nil {
			conn.Close()
			return nil, fmt.Errorf("401 without a realm: %w", err)
		}
		if err := nonce.GetFrom(m); err != nil {
			conn.Close()
			return nil, fmt.Errorf("401 without a nonce: %w", err)
		}
		r.realm, r.nonce = realm.String(), nonce.String()
		m, err = r.do(stun.MethodAllocate, attrs...)
	}
	if err != nil {
		conn.Close()
		return nil, err
	}
	if code := errCode(m); code != 0 {
		conn.Close()
		return nil, fmt.Errorf("Allocate: error %d", code)
	}
	var relayed stun.XORMappedAddress
	if err := relayed.GetFromAs(m, stun.AttrXORRelayedAddress); err != nil {
		conn.Close()
		return nil, fmt.Errorf("Allocate: no relayed address: %w", err)
	}
	if (relayed.IP.To4() != nil) != (family == 4) {
		conn.Close()
		return nil, fmt.Errorf("asked for an IPv%d relay, got %s", family, relayed.IP)
	}
	r.Relayed = relayed.IP
	return r, nil
}

// Permit asks for a permission to addr, sent in the family it is written
// in: 0 when granted, else the error code.
func (r *rawRelay) Permit(addr string) (int, error) {
	ip := net.ParseIP(addr)
	if ip == nil {
		return 0, fmt.Errorf("%q is not an address", addr)
	}
	m, err := r.do(stun.MethodCreatePermission, xorPeer{ip: ip, v6: strings.Contains(addr, ":")})
	if err != nil {
		return 0, err
	}
	return errCode(m), nil
}

// Release ends the allocation (a Refresh with lifetime 0).
func (r *rawRelay) Release() {
	_, _ = r.do(stun.MethodRefresh, stun.RawAttribute{Type: stun.AttrLifetime, Value: []byte{0, 0, 0, 0}})
	r.conn.Close()
}

// do sends one request, authenticated once the realm and nonce are known,
// and returns the response to it (UDP: sent up to 4 times).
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
	buf := make([]byte, 1500)
	for try := 0; try < 4; try++ {
		if _, err := r.conn.Write(req.Raw); err != nil {
			return nil, err
		}
		_ = r.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		for {
			n, err := r.conn.Read(buf)
			if err != nil {
				break // a timeout: send again
			}
			resp := &stun.Message{Raw: append([]byte(nil), buf[:n]...)}
			if resp.Decode() != nil || resp.TransactionID != req.TransactionID {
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

// xorPeer is an XOR-PEER-ADDRESS (port 9), IPv6 when v6 even for an
// IPv4-mapped address, which pion's XORMappedAddress would send as IPv4.
type xorPeer struct {
	ip net.IP
	v6 bool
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
	binary.BigEndian.PutUint16(v[2:4], 9^0x2112)
	key := make([]byte, 16)
	binary.BigEndian.PutUint32(key[0:4], 0x2112A442)
	copy(key[4:], m.TransactionID[:])
	for i := range ip {
		v[4+i] = ip[i] ^ key[i]
	}
	m.Add(stun.AttrXORPeerAddress, v)
	return nil
}
