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

import (
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"strings"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// DNS is the zone's authoritative server, and the only resolver of the
// bundle test's world: no upstream, so a name outside the zone does not
// exist. It answers A (static records and wildcards), TXT (the record sets
// the API wrote), CNAME (static records; a query of another type gets the
// target's records after the CNAME, as a resolver answers), SOA and NS at
// the apex, whose one name server is itself.
type DNS struct {
	Zone *Zone
	// Static: other zones it serves the same way, which the API does not
	// write (a domain whose DNS is elsewhere: the frames' own, ADR-0013
	// §7.1, its _acme-challenge a CNAME into Zone).
	Static []*Zone
	SelfIP string // the address of ns.<apex>
	// Views: for a query from one client address, other A records (the
	// bundle test: pebble validates HTTP-01 at the address that stands in
	// for the TURN host's published port 80).
	Views map[string]map[string]string
	Log   func(event string, fields map[string]any)
}

// Answer builds the reply to one query message from client.
func (d *DNS) Answer(req []byte, client string) ([]byte, error) {
	var p dnsmessage.Parser
	h, err := p.Start(req)
	if err != nil {
		return nil, err
	}
	q, err := p.Question()
	if err != nil {
		return nil, err
	}
	name := canonical(q.Name.String())
	rcode, answers, authority, extra := d.resolve(name, q.Type, client)
	if d.Log != nil {
		d.Log("dns.query", map[string]any{"name": name, "type": q.Type.String(), "rcode": rcode.String(),
			"answers": len(answers), "client": client})
	}
	resp := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: h.ID, Response: true, Authoritative: rcode != dnsmessage.RCodeRefused,
		RecursionDesired: h.RecursionDesired, RCode: rcode})
	resp.EnableCompression()
	if err := resp.StartQuestions(); err != nil {
		return nil, err
	}
	if err := resp.Question(q); err != nil {
		return nil, err
	}
	for i, section := range [][]rr{answers, authority, extra} {
		var start func() error
		switch i {
		case 0:
			start = resp.StartAnswers
		case 1:
			start = resp.StartAuthorities
		default:
			start = resp.StartAdditionals
		}
		if err := start(); err != nil {
			return nil, err
		}
		for _, r := range section {
			if err := r(&resp); err != nil {
				return nil, err
			}
		}
	}
	return resp.Finish()
}

type rr func(b *dnsmessage.Builder) error

func (d *DNS) hdr(name string, t dnsmessage.Type, ttl uint32) dnsmessage.ResourceHeader {
	return dnsmessage.ResourceHeader{Name: dnsmessage.MustNewName(name + "."), Type: t, Class: dnsmessage.ClassINET, TTL: ttl}
}

func (d *DNS) soa(z *Zone) rr {
	return func(b *dnsmessage.Builder) error {
		return b.SOAResource(d.hdr(z.Apex, dnsmessage.TypeSOA, 60), dnsmessage.SOAResource{
			NS: dnsmessage.MustNewName("ns." + z.Apex + "."), MBox: dnsmessage.MustNewName("hostmaster." + z.Apex + "."),
			Serial: uint32(time.Now().Unix()), Refresh: 60, Retry: 60, Expire: 600, MinTTL: 5,
		})
	}
}

func (d *DNS) a(name, ip string) rr {
	return func(b *dnsmessage.Builder) error {
		addr, err := netip.ParseAddr(ip)
		if err != nil || !addr.Is4() {
			return errors.New("dns: not an IPv4 address: " + ip)
		}
		return b.AResource(d.hdr(name, dnsmessage.TypeA, 5), dnsmessage.AResource{A: addr.As4()})
	}
}

// ZoneOf is the served zone name is in (the closest apex), or nil.
func (d *DNS) ZoneOf(name string) *Zone {
	var best *Zone
	for _, z := range append([]*Zone{d.Zone}, d.Static...) {
		if z.InZone(name) && (best == nil || len(z.Apex) > len(best.Apex)) {
			best = z
		}
	}
	return best
}

func (d *DNS) resolve(name string, t dnsmessage.Type, client string) (dnsmessage.RCode, []rr, []rr, []rr) {
	z := d.ZoneOf(name)
	if z == nil {
		return dnsmessage.RCodeRefused, nil, nil, nil
	}
	if target := z.CNAME(name); target != "" {
		cname := func(b *dnsmessage.Builder) error {
			return b.CNAMEResource(d.hdr(name, dnsmessage.TypeCNAME, 5), dnsmessage.CNAMEResource{CNAME: dnsmessage.MustNewName(target + ".")})
		}
		if t == dnsmessage.TypeCNAME || d.ZoneOf(target) == nil || d.ZoneOf(target).CNAME(target) != "" {
			// The alias alone: asked for, or its target outside what this
			// server serves, or a chain (none in the world: one step only).
			return dnsmessage.RCodeSuccess, []rr{cname}, nil, nil
		}
		rcode, answers, authority, extra := d.resolve(target, t, client)
		return rcode, append([]rr{cname}, answers...), authority, extra
	}
	ns := "ns." + z.Apex
	ip := z.A(name)
	if v, ok := d.Views[client][name]; ok {
		ip = v
	}
	if name == ns {
		ip = d.SelfIP
	}
	txt := z.TXT(name)
	exists := ip != "" || len(txt) > 0 || name == z.Apex
	switch {
	case t == dnsmessage.TypeA && ip != "":
		return dnsmessage.RCodeSuccess, []rr{d.a(name, ip)}, nil, nil
	case t == dnsmessage.TypeTXT && len(txt) > 0:
		var out []rr
		for _, v := range txt {
			v := strings.Trim(v, `"`)
			out = append(out, func(b *dnsmessage.Builder) error {
				return b.TXTResource(d.hdr(name, dnsmessage.TypeTXT, 5), dnsmessage.TXTResource{TXT: []string{v}})
			})
		}
		return dnsmessage.RCodeSuccess, out, nil, nil
	case t == dnsmessage.TypeSOA && name == z.Apex:
		return dnsmessage.RCodeSuccess, []rr{d.soa(z)}, nil, nil
	case t == dnsmessage.TypeNS && name == z.Apex:
		return dnsmessage.RCodeSuccess, []rr{func(b *dnsmessage.Builder) error {
			return b.NSResource(d.hdr(z.Apex, dnsmessage.TypeNS, 60), dnsmessage.NSResource{NS: dnsmessage.MustNewName(ns + ".")})
		}}, nil, []rr{d.a(ns, d.SelfIP)}
	case exists:
		return dnsmessage.RCodeSuccess, nil, []rr{d.soa(z)}, nil
	default:
		return dnsmessage.RCodeNameError, nil, []rr{d.soa(z)}, nil
	}
}

// ServeUDP answers queries on conn until it is closed.
func (d *DNS) ServeUDP(conn net.PacketConn) error {
	buf := make([]byte, 1500)
	for {
		n, from, err := conn.ReadFrom(buf)
		if err != nil {
			return err
		}
		if out, err := d.Answer(buf[:n], hostOf(from)); err == nil {
			_, _ = conn.WriteTo(out, from)
		}
	}
}

// ServeTCP answers length-prefixed queries on every connection l accepts.
func (d *DNS) ServeTCP(l net.Listener) error {
	for {
		c, err := l.Accept()
		if err != nil {
			return err
		}
		go func() {
			defer c.Close()
			_ = c.SetDeadline(time.Now().Add(10 * time.Second))
			for {
				var n uint16
				if err := binary.Read(c, binary.BigEndian, &n); err != nil {
					return
				}
				msg := make([]byte, n)
				if _, err := io.ReadFull(c, msg); err != nil {
					return
				}
				out, err := d.Answer(msg, hostOf(c.RemoteAddr()))
				if err != nil {
					return
				}
				if err := binary.Write(c, binary.BigEndian, uint16(len(out))); err != nil {
					return
				}
				if _, err := c.Write(out); err != nil {
					return
				}
			}
		}()
	}
}

// hostOf is an address without its port.
func hostOf(a net.Addr) string {
	h, _, err := net.SplitHostPort(a.String())
	if err != nil {
		return a.String()
	}
	return h
}
