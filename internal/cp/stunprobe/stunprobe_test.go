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

package stunprobe

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/pion/turn/v4"
)

// stunServer runs pion's TURN server on loopback, which answers binding
// requests as coturn does, and returns its port.
func stunServer(t *testing.T) uint16 {
	t.Helper()
	udp, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv, err := turn.NewServer(turn.ServerConfig{
		Realm:       "lem.test",
		AuthHandler: func(string, string, net.Addr) ([]byte, bool) { return nil, false },
		PacketConnConfigs: []turn.PacketConnConfig{{
			PacketConn: udp,
			RelayAddressGenerator: &turn.RelayAddressGeneratorStatic{
				RelayAddress: net.ParseIP("127.0.0.1"), Address: "127.0.0.1",
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	return uint16(udp.LocalAddr().(*net.UDPAddr).Port)
}

// silent is a UDP socket on 127.0.0.1 that reads and never answers.
func silent(t *testing.T) uint16 { return silentAt(t, "127.0.0.1:0") }

// silentAt is silent at addr.
func silentAt(t *testing.T, addr string) uint16 {
	t.Helper()
	c, err := net.ListenPacket("udp4", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	go func() {
		buf := make([]byte, 1500)
		for {
			if _, _, err := c.ReadFrom(buf); err != nil {
				return
			}
		}
	}()
	return uint16(c.LocalAddr().(*net.UDPAddr).Port)
}

func names(m map[string][]netip.Addr) Lookup {
	return func(_ context.Context, h string) ([]netip.Addr, error) {
		if a, ok := m[h]; ok {
			return a, nil
		}
		return nil, &net.DNSError{Err: "no such host", Name: h, IsNotFound: true}
	}
}

var loopback = names(map[string][]netip.Addr{"stun.lem.test": {netip.MustParseAddr("127.0.0.1")}})

func run(t *testing.T, arg string, lookup Lookup) (int, string) {
	t.Helper()
	var out, errOut bytes.Buffer
	code := Main(context.Background(), []string{arg}, &out, &errOut, lookup)
	return code, out.String() + errOut.String()
}

// A STUN server that answers: 0, and the address it saw.
func TestAnsweringServerSucceeds(t *testing.T) {
	port := stunServer(t)
	code, out := run(t, fmt.Sprintf("stun.lem.test:%d", port), loopback)
	if code != 0 || !strings.Contains(out, "answered: this host is 127.0.0.1:") {
		t.Fatalf("%d %q", code, out)
	}
}

// The staging deployment's case: a name that does not resolve is 3, said so.
func TestNameDoesNotResolve(t *testing.T) {
	code, out := run(t, "nostun.lem.test:3478", loopback)
	if code != 3 || out != "the name does not resolve\n" {
		t.Fatalf("%d %q", code, out)
	}
}

// A name that resolves to an address where nothing answers STUN: 3, with
// the address, within the probe's bound.
func TestNoAnswer(t *testing.T) {
	port := silent(t)
	start := time.Now()
	code, out := run(t, fmt.Sprintf("stun.lem.test:%d", port), loopback)
	if code != 3 || out != "no answer from 127.0.0.1\n" {
		t.Fatalf("%d %q", code, out)
	}
	if d := time.Since(start); d > Timeout+time.Second {
		t.Fatalf("took %s", d)
	}
}

func TestBadArgumentsAreUsageErrors(t *testing.T) {
	for _, arg := range []string{"", "stun.lem.test", "stun.lem.test:0", "stun.lem.test:99999", ":3478"} {
		if code, _ := run(t, arg, loopback); code != 2 {
			t.Errorf("%q: %d", arg, code)
		}
	}
}

// IPv4 first: under the cap of maxAddrs, the IPv4 address that answers is
// kept over the IPv6 ones listed before it.
func TestIPv4First(t *testing.T) {
	port := stunServer(t)
	var as []netip.Addr
	for i := range maxAddrs {
		as = append(as, netip.MustParseAddr(fmt.Sprintf("2001:db8::%d", i+1)))
	}
	as = append(as, netip.MustParseAddr("127.0.0.1"))
	l := names(map[string][]netip.Addr{"stun.lem.test": as})
	r, err := Probe(context.Background(), fmt.Sprintf("stun.lem.test:%d", port), l)
	if err != nil || r.Server.Addr() != netip.MustParseAddr("127.0.0.1") {
		t.Fatalf("%+v %v", r, err)
	}
}

// A name whose first two addresses are silent and whose third answers: an
// answer, at once, within Main's budget. Tried one after another, the two
// silent ones would use 7 s of the 5.
func TestSilentAddressesFirst(t *testing.T) {
	port := stunServer(t)
	silentAt(t, fmt.Sprintf("127.0.0.2:%d", port))
	silentAt(t, fmt.Sprintf("127.0.0.3:%d", port))
	l := names(map[string][]netip.Addr{"stun.lem.test": {
		netip.MustParseAddr("127.0.0.2"), netip.MustParseAddr("127.0.0.3"), netip.MustParseAddr("127.0.0.1"),
	}})
	start := time.Now()
	code, out := run(t, fmt.Sprintf("stun.lem.test:%d", port), l)
	if code != 0 || !strings.HasPrefix(out, fmt.Sprintf("127.0.0.1:%d answered", port)) {
		t.Fatalf("%d %q", code, out)
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("took %s", d)
	}
}

// Only a name with no address reads as one that does not resolve; a lookup
// that failed (a resolver timing out, SERVFAIL) says so instead.
func TestLookupFailure(t *testing.T) {
	for _, c := range []struct {
		err   error
		addrs []netip.Addr
		want  string
	}{
		{&net.DNSError{Err: "no such host", Name: "x", IsNotFound: true}, nil, "the name does not resolve\n"},
		{nil, nil, "the name does not resolve\n"},
		{&net.DNSError{Err: "i/o timeout", Name: "x", IsTimeout: true}, nil, "the name could not be looked up\n"},
		{&net.DNSError{Err: "server misbehaving", Name: "x"}, nil, "the name could not be looked up\n"},
		{context.DeadlineExceeded, nil, "the name could not be looked up\n"},
	} {
		l := func(context.Context, string) ([]netip.Addr, error) { return c.addrs, c.err }
		if code, out := run(t, "stun.lem.test:3478", l); code != 3 || out != c.want {
			t.Errorf("%v: %d %q, want %q", c.err, code, out, c.want)
		}
	}
}

func header(typ uint16, length int, tx [12]byte) []byte {
	b := make([]byte, headerLen)
	binary.BigEndian.PutUint16(b[0:], typ)
	binary.BigEndian.PutUint16(b[2:], uint16(length))
	binary.BigEndian.PutUint32(b[4:], magicCookie)
	copy(b[8:], tx[:])
	return b
}

// The answer's checks: another transaction, a request, a bad length and an
// error answer are not a success; XOR-MAPPED-ADDRESS decodes.
func TestParse(t *testing.T) {
	tx := [12]byte{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12}
	other := [12]byte{9}
	if _, ok, isErr := parse(header(bindingSuccess, 0, other), tx); ok || isErr {
		t.Fatal("another transaction taken")
	}
	if _, ok, _ := parse(header(bindingRequest, 0, tx), tx); ok {
		t.Fatal("a request taken as an answer")
	}
	if _, ok, _ := parse(header(bindingSuccess, 8, tx), tx); ok {
		t.Fatal("a length beyond the packet taken")
	}
	if _, ok, isErr := parse(header(bindingError, 0, tx), tx); ok || !isErr {
		t.Fatal("an error answer not seen")
	}
	// 192.0.2.7:4242, XORed with the cookie.
	attr := []byte{0x00, 0x20, 0x00, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0}
	binary.BigEndian.PutUint16(attr[6:], 4242^uint16(magicCookie>>16))
	binary.BigEndian.PutUint32(attr[8:], binary.BigEndian.Uint32([]byte{192, 0, 2, 7})^magicCookie)
	b := append(header(bindingSuccess, len(attr), tx), attr...)
	a, ok, _ := parse(b, tx)
	if !ok || a != netip.MustParseAddrPort("192.0.2.7:4242") {
		t.Fatalf("%v %v", a, ok)
	}
}

// An IPv6 XOR-MAPPED-ADDRESS: the address XORed with the cookie and the
// transaction ID (RFC 8489 §14.2).
func TestParseIPv6(t *testing.T) {
	tx := [12]byte{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12}
	want := netip.MustParseAddrPort("[2001:db8::7]:4242")
	key := binary.BigEndian.AppendUint32(nil, magicCookie)
	key = append(key, tx[:]...)
	ip := want.Addr().As16()
	attr := []byte{0x00, 0x20, 0x00, 20, 0x00, 0x02, 0, 0}
	binary.BigEndian.PutUint16(attr[6:], want.Port()^uint16(magicCookie>>16))
	for i := range ip {
		attr = append(attr, ip[i]^key[i])
	}
	a, ok, _ := parse(append(header(bindingSuccess, len(attr), tx), attr...), tx)
	if !ok || a != want {
		t.Fatalf("%v %v", a, ok)
	}
}

// Truncated or malformed attributes are skipped, never read past: a
// success with no address it can name.
func TestParseTruncated(t *testing.T) {
	tx := [12]byte{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12}
	for name, attr := range map[string][]byte{
		"length past the message": {0x00, 0x20, 0x00, 0x40, 0x00, 0x01, 0, 0},
		"IPv4 value too short":    {0x00, 0x20, 0x00, 0x04, 0x00, 0x01, 0x12, 0x34},
		"IPv4 family, IPv6 size":  append([]byte{0x00, 0x20, 0x00, 20, 0x00, 0x01, 0, 0}, make([]byte, 16)...),
		"IPv6 family, IPv4 size":  {0x00, 0x20, 0x00, 0x08, 0x00, 0x02, 0, 0, 1, 2, 3, 4},
		"unknown family":          {0x00, 0x20, 0x00, 0x08, 0x00, 0x07, 0, 0, 1, 2, 3, 4},
		"a header alone":          {0x00, 0x20, 0x00, 0x00},
	} {
		a, ok, isErr := parse(append(header(bindingSuccess, len(attr), tx), attr...), tx)
		if !ok || isErr || a.IsValid() {
			t.Errorf("%s: %v %v %v", name, a, ok, isErr)
		}
	}
}

// parse never panics, whatever arrives on the socket.
func FuzzParse(f *testing.F) {
	tx := [12]byte{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12}
	f.Add(header(bindingSuccess, 0, tx))
	f.Add(append(header(bindingSuccess, 12, tx), 0x00, 0x20, 0x00, 0x08, 0x00, 0x01, 0, 0, 1, 2, 3, 4))
	f.Add(append(header(bindingSuccess, 8, tx), 0x00, 0x01, 0xff, 0xff, 0, 0, 0, 0))
	f.Fuzz(func(t *testing.T, b []byte) {
		if len(b) >= headerLen {
			copy(b[4:], header(0, 0, tx)[4:]) // the cookie and tx, so the attributes are reached
		}
		parse(b, tx)
	})
}
