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

// silent is a UDP socket that reads and never answers.
func silent(t *testing.T) uint16 {
	t.Helper()
	c, err := net.ListenPacket("udp4", "127.0.0.1:0")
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
func TestAnswered(t *testing.T) {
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

func TestUsage(t *testing.T) {
	for _, arg := range []string{"", "stun.lem.test", "stun.lem.test:0", "stun.lem.test:99999", ":3478"} {
		if code, _ := run(t, arg, loopback); code != 2 {
			t.Errorf("%q: %d", arg, code)
		}
	}
}

// IPv4 first, then the rest: an unanswered IPv6 address does not hide an
// IPv4 one that answers.
func TestIPv4First(t *testing.T) {
	port := stunServer(t)
	l := names(map[string][]netip.Addr{"stun.lem.test": {netip.MustParseAddr("::1"), netip.MustParseAddr("127.0.0.1")}})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	r, err := Probe(ctx, fmt.Sprintf("stun.lem.test:%d", port), l)
	if err != nil || r.Server.Addr() != netip.MustParseAddr("127.0.0.1") {
		t.Fatalf("%+v %v", r, err)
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
