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

package main

// A path cut, as a network change on the machine's side (ADR-0017 §1):
// every UDP socket the fake host's ICE holds at the cut (host and server-
// reflexive candidates, and relay allocations over UDP) goes silent both
// ways, for good, so ICE truly goes disconnected at both ends. Sockets
// opened after it (an ICE restart gathers anew) work: a restart truly
// re-establishes a path. GET :8091/restart?do=cut.

import (
	"net"
	"sync/atomic"

	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
)

var (
	// sockGen counts cuts: a socket made in generation g is dead once
	// cutAt >= g.
	sockGen atomic.Int64
	cutAt   = func() *atomic.Int64 { v := &atomic.Int64{}; v.Store(-1); return v }()
)

// cutPath silences every socket open now.
func cutPath() {
	cutAt.Store(sockGen.Add(1) - 1)
}

func deadGen(g int64) bool { return g <= cutAt.Load() }

// cutNet is the standard network with its UDP sockets cuttable.
type cutNet struct{ *stdnet.Net }

func newCutNet() (transport.Net, error) {
	n, err := stdnet.NewNet()
	if err != nil {
		return nil, err
	}
	return cutNet{n}, nil
}

func (n cutNet) ListenUDP(network string, addr *net.UDPAddr) (transport.UDPConn, error) {
	c, err := n.Net.ListenUDP(network, addr)
	if err != nil {
		return nil, err
	}
	return &cutUDP{UDPConn: c, gen: sockGen.Load()}, nil
}

func (n cutNet) ListenPacket(network, address string) (net.PacketConn, error) {
	c, err := n.Net.ListenPacket(network, address)
	if err != nil {
		return nil, err
	}
	return &cutPacket{PacketConn: c, gen: sockGen.Load()}, nil
}

type cutUDP struct {
	transport.UDPConn
	gen int64
}

func (c *cutUDP) ReadFrom(p []byte) (int, net.Addr, error) {
	for {
		n, a, err := c.UDPConn.ReadFrom(p)
		if err != nil || !deadGen(c.gen) {
			return n, a, err
		}
	}
}

func (c *cutUDP) ReadFromUDP(p []byte) (int, *net.UDPAddr, error) {
	for {
		n, a, err := c.UDPConn.ReadFromUDP(p)
		if err != nil || !deadGen(c.gen) {
			return n, a, err
		}
	}
}

func (c *cutUDP) ReadMsgUDP(p, oob []byte) (int, int, int, *net.UDPAddr, error) {
	for {
		n, oobn, flags, a, err := c.UDPConn.ReadMsgUDP(p, oob)
		if err != nil || !deadGen(c.gen) {
			return n, oobn, flags, a, err
		}
	}
}

func (c *cutUDP) Read(p []byte) (int, error) {
	for {
		n, err := c.UDPConn.Read(p)
		if err != nil || !deadGen(c.gen) {
			return n, err
		}
	}
}

func (c *cutUDP) WriteTo(p []byte, a net.Addr) (int, error) {
	if deadGen(c.gen) {
		return len(p), nil
	}
	return c.UDPConn.WriteTo(p, a)
}

func (c *cutUDP) WriteToUDP(p []byte, a *net.UDPAddr) (int, error) {
	if deadGen(c.gen) {
		return len(p), nil
	}
	return c.UDPConn.WriteToUDP(p, a)
}

func (c *cutUDP) WriteMsgUDP(p, oob []byte, a *net.UDPAddr) (int, int, error) {
	if deadGen(c.gen) {
		return len(p), len(oob), nil
	}
	return c.UDPConn.WriteMsgUDP(p, oob, a)
}

func (c *cutUDP) Write(p []byte) (int, error) {
	if deadGen(c.gen) {
		return len(p), nil
	}
	return c.UDPConn.Write(p)
}

type cutPacket struct {
	net.PacketConn
	gen int64
}

func (c *cutPacket) ReadFrom(p []byte) (int, net.Addr, error) {
	for {
		n, a, err := c.PacketConn.ReadFrom(p)
		if err != nil || !deadGen(c.gen) {
			return n, a, err
		}
	}
}

func (c *cutPacket) WriteTo(p []byte, a net.Addr) (int, error) {
	if deadGen(c.gen) {
		return len(p), nil
	}
	return c.PacketConn.WriteTo(p, a)
}
