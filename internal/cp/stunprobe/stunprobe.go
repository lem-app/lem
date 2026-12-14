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
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	bindingRequest       = 0x0001
	bindingSuccess       = 0x0101
	bindingError         = 0x0111
	magicCookie          = 0x2112A442
	attrMappedAddress    = 0x0001
	attrXORMappedAddress = 0x0020
	headerLen            = 20
)

const Timeout = 5 * time.Second

const maxAddrs = 4

var ErrNoName = errors.New("the name does not resolve")

var ErrLookup = errors.New("the name could not be looked up")

type NoAnswerError struct{ Addrs []netip.Addr }

func (e *NoAnswerError) Error() string {
	s := make([]string, len(e.Addrs))
	for i, a := range e.Addrs {
		s[i] = a.String()
	}
	return "no answer from " + strings.Join(s, ", ")
}

var ErrRefused = errors.New("the server answered with an error")

type Result struct {
	Server netip.AddrPort
	Mapped netip.AddrPort
}

type Lookup func(ctx context.Context, host string) ([]netip.Addr, error)

func Probe(ctx context.Context, hostport string, lookup Lookup) (Result, error) {
	host, port, err := splitHostPort(hostport)
	if err != nil {
		return Result{}, err
	}
	if lookup == nil {
		lookup = func(ctx context.Context, h string) ([]netip.Addr, error) {
			return net.DefaultResolver.LookupNetIP(ctx, "ip", h)
		}
	}
	addrs, err := lookup(ctx, host)
	var dnsErr *net.DNSError
	switch {
	case err == nil && len(addrs) == 0, errors.As(err, &dnsErr) && dnsErr.IsNotFound:
		return Result{}, ErrNoName
	case err != nil:
		return Result{}, ErrLookup
	}
	for i, a := range addrs {
		addrs[i] = a.Unmap()
	}
	// IPv4 first: the relay's coturn listens on its IPv4 address.
	slices.SortStableFunc(addrs, func(a, b netip.Addr) int {
		switch {
		case a.Is4() == b.Is4():
			return 0
		case a.Is4():
			return -1
		}
		return 1
	})
	if len(addrs) > maxAddrs {
		addrs = addrs[:maxAddrs]
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type outcome struct {
		r   Result
		err error
	}
	done := make(chan outcome, len(addrs))
	for _, a := range addrs {
		go func() {
			r, err := probeOne(ctx, netip.AddrPortFrom(a, port))
			done <- outcome{r, err}
		}()
	}
	var errorAnswer bool
	for range addrs {
		o := <-done
		if o.err == nil {
			return o.r, nil
		}
		errorAnswer = errorAnswer || errors.Is(o.err, ErrRefused)
	}
	if errorAnswer {
		return Result{}, ErrRefused
	}
	return Result{}, &NoAnswerError{Addrs: addrs}
}

func splitHostPort(hostport string) (string, uint16, error) {
	host, p, err := net.SplitHostPort(hostport)
	if err != nil || host == "" || len(host) > 253 {
		return "", 0, fmt.Errorf("%q is not HOST:PORT", hostport)
	}
	n, err := strconv.ParseUint(p, 10, 16)
	if err != nil || n == 0 {
		return "", 0, fmt.Errorf("%q is not HOST:PORT", hostport)
	}
	return host, uint16(n), nil
}

func probeOne(ctx context.Context, to netip.AddrPort) (Result, error) {
	c, err := net.DialUDP("udp", nil, net.UDPAddrFromAddrPort(to))
	if err != nil {
		return Result{}, err
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { _ = c.SetReadDeadline(time.Now()) })
	defer stop()
	var tx [12]byte
	if _, err := rand.Read(tx[:]); err != nil {
		return Result{}, err
	}
	req := make([]byte, headerLen)
	binary.BigEndian.PutUint16(req[0:], bindingRequest)
	binary.BigEndian.PutUint32(req[4:], magicCookie)
	copy(req[8:], tx[:])
	buf := make([]byte, 1500)
	for rto := 500 * time.Millisecond; rto <= 2*time.Second; rto *= 2 {
		if ctx.Err() != nil {
			return Result{}, ctx.Err()
		}
		if _, err := c.Write(req); err != nil {
			return Result{}, err
		}
		until := time.Now().Add(rto)
		if d, ok := ctx.Deadline(); ok && d.Before(until) {
			until = d
		}
		if err := c.SetReadDeadline(until); err != nil {
			return Result{}, err
		}
		for {
			n, err := c.Read(buf)
			if err != nil {
				var ne net.Error
				if errors.As(err, &ne) && ne.Timeout() {
					break
				}
				return Result{}, err
			}
			mapped, ok, isErr := parse(buf[:n], tx)
			if isErr {
				return Result{}, ErrRefused
			}
			if ok {
				return Result{Server: to, Mapped: mapped}, nil
			}
		}
		if ctx.Err() != nil {
			return Result{}, ctx.Err()
		}
	}
	return Result{}, context.DeadlineExceeded
}

func parse(b []byte, tx [12]byte) (mapped netip.AddrPort, ok, isErr bool) {
	if len(b) < headerLen || binary.BigEndian.Uint32(b[4:]) != magicCookie || [12]byte(b[8:20]) != tx {
		return netip.AddrPort{}, false, false
	}
	length := int(binary.BigEndian.Uint16(b[2:]))
	if length%4 != 0 || headerLen+length > len(b) {
		return netip.AddrPort{}, false, false
	}
	switch binary.BigEndian.Uint16(b[0:]) {
	case bindingError:
		return netip.AddrPort{}, false, true
	case bindingSuccess:
	default:
		return netip.AddrPort{}, false, false
	}
	attrs := b[headerLen : headerLen+length]
	var plain netip.AddrPort
	for len(attrs) >= 4 {
		typ, n := binary.BigEndian.Uint16(attrs[0:]), int(binary.BigEndian.Uint16(attrs[2:]))
		if 4+n > len(attrs) {
			break
		}
		v := attrs[4 : 4+n]
		switch typ {
		case attrXORMappedAddress:
			if a, good := address(v, b[4:20]); good {
				return a, true, false
			}
		case attrMappedAddress:
			if a, good := address(v, nil); good {
				plain = a
			}
		}
		attrs = attrs[min(len(attrs), 4+(n+3)&^3):]
	}
	return plain, true, false
}

func address(v, key []byte) (netip.AddrPort, bool) {
	if len(v) < 4 {
		return netip.AddrPort{}, false
	}
	port := binary.BigEndian.Uint16(v[2:])
	var ip []byte
	switch v[1] {
	case 0x01:
		if len(v) != 8 {
			return netip.AddrPort{}, false
		}
		ip = slices.Clone(v[4:8])
	case 0x02:
		if len(v) != 20 {
			return netip.AddrPort{}, false
		}
		ip = slices.Clone(v[4:20])
	default:
		return netip.AddrPort{}, false
	}
	if key != nil {
		port ^= uint16(magicCookie >> 16)
		for i := range ip {
			ip[i] ^= key[i]
		}
	}
	a, _ := netip.AddrFromSlice(ip)
	return netip.AddrPortFrom(a, port), true
}

func Main(ctx context.Context, args []string, stdout, stderr io.Writer, lookup Lookup) int {
	if len(args) != 1 {
		fmt.Fprintln(stderr, "usage: lem-control stun-probe HOST:PORT")
		return 2
	}
	if _, _, err := splitHostPort(args[0]); err != nil {
		fmt.Fprintln(stderr, "lem-control stun-probe:", err)
		return 2
	}
	ctx, cancel := context.WithTimeout(ctx, Timeout)
	defer cancel()
	r, err := Probe(ctx, args[0], lookup)
	if err != nil {
		fmt.Fprintln(stdout, err)
		return 3
	}
	if r.Mapped.IsValid() {
		fmt.Fprintf(stdout, "%s answered: this host is %s\n", r.Server, r.Mapped)
	} else {
		fmt.Fprintf(stdout, "%s answered\n", r.Server)
	}
	return 0
}
