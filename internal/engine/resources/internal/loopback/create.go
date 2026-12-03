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

package loopback

import (
	"context"
	"net"
	"net/netip"
	"os/user"
	"strconv"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// CreateRequest is app.create's upstream part, from the decoded args.
type CreateRequest struct {
	Port        uint16
	Addr        *netip.Addr       // nil: probe 127.0.0.1, then ::1
	ListenerUID *wire.ListenerUID // the owner's approval of another UID, or "none"
}

type candidate struct {
	ap      netip.AddrPort
	l       Listener
	answers bool
}

// Choose decides app.create's upstream and listener pin (§3.3, §4.2):
//
//   - with no addr, the first of 127.0.0.1 and ::1 whose listener is the
//     engine's UID, else the first that answers a TCP connect, else
//     127.0.0.1;
//   - with no listener_uid: an engine-UID listener, or nothing listening,
//     pins the engine's UID; another UID fails foreign_listener with that
//     UID and its user name; a connect that succeeds with no matching row
//     fails foreign_listener with listener "none";
//   - listener_uid U pins U if the listener is U or nothing listens;
//     listener_uid "none" pins none if no row matches.
//
// The upstream never changes after this.
func Choose(ctx context.Context, req CreateRequest, engineUID uint32, procRoot string) (resource.Upstream, resource.ListenerPin, error) {
	if req.Port == 0 {
		return resource.Upstream{}, resource.ListenerPin{}, resource.Errorf(resource.ErrInvalidArgument, "port must be 1 to 65535", "")
	}
	if procRoot == "" {
		procRoot = "/proc"
	}
	addrs := []netip.Addr{netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("::1")}
	if req.Addr != nil {
		addrs = []netip.Addr{*req.Addr}
	}
	tables, err := ReadTables(procRoot)
	if err != nil {
		return resource.Upstream{}, resource.ListenerPin{}, resource.Errorf(resource.ErrInternal, "listener check failed", err.Error())
	}
	var cands []candidate
	for _, a := range addrs {
		up := resource.Upstream{Kind: resource.UpstreamLoopback, Addr: netip.AddrPortFrom(a, req.Port)}
		if err := resource.ValidateUpstream(up); err != nil {
			return resource.Upstream{}, resource.ListenerPin{}, err
		}
		cands = append(cands, candidate{ap: up.Addr, l: FindListener(tables, up.Addr), answers: answers(ctx, up.Addr)})
	}
	c := cands[0]
	if req.Addr == nil {
		c = pick(cands, engineUID)
	}
	up := resource.Upstream{Kind: resource.UpstreamLoopback, Addr: c.ap}
	pin, err := decidePin(c, req.ListenerUID, engineUID)
	return up, pin, err
}

func pick(cs []candidate, engineUID uint32) candidate {
	for _, c := range cs {
		if c.l.Found && !c.l.Ambiguous && c.l.UID == engineUID {
			return c
		}
	}
	for _, c := range cs {
		if c.answers {
			return c
		}
	}
	return cs[0]
}

func decidePin(c candidate, want *wire.ListenerUID, engineUID uint32) (resource.ListenerPin, error) {
	// An approval pins only what was observed now (review 1 S7): "none"
	// needs a connect that succeeds with no matching row, and another UID
	// needs a listener of exactly that UID. Naming the engine's own UID is
	// the default and needs neither.
	switch {
	case want != nil && want.None:
		if c.l.Found {
			return resource.ListenerPin{}, foreign(c)
		}
		if !c.answers {
			return resource.ListenerPin{}, notObserved()
		}
		return resource.ListenerPin{None: true}, nil
	case want != nil && want.UID != engineUID:
		if c.l.Found && (c.l.Ambiguous || c.l.UID != want.UID) {
			return resource.ListenerPin{}, foreign(c)
		}
		if !c.l.Found {
			if c.answers {
				return resource.ListenerPin{}, foreign(c)
			}
			return resource.ListenerPin{}, notObserved()
		}
		return resource.ListenerPin{UID: want.UID}, nil
	}
	if c.l.Found {
		if !c.l.Ambiguous && c.l.UID == engineUID {
			return resource.ListenerPin{UID: engineUID}, nil
		}
		return resource.ListenerPin{}, foreign(c)
	}
	if c.answers {
		return resource.ListenerPin{}, foreign(c)
	}
	return resource.ListenerPin{UID: engineUID}, nil
}

func notObserved() error {
	return resource.Errorf(resource.ErrInvalidArgument, "listener_uid does not match the current listener", "")
}

// foreign is the foreign_listener result, carrying the UID shown to the
// owner (or "none") so that approval is a re-submission with that value.
func foreign(c candidate) error {
	e := resource.Errorf(resource.ErrForeignListener, "the port is held by another user", c.ap.String())
	switch {
	case c.l.Ambiguous:
	case c.l.Found:
		l := &wire.OpListener{UID: c.l.UID}
		if u, err := user.LookupId(strconv.FormatUint(uint64(c.l.UID), 10)); err == nil && printable64(u.Username) {
			l.User = u.Username
		}
		e.Listener = l
	default:
		e.Listener = &wire.OpListener{None: true}
	}
	return e
}

func printable64(s string) bool {
	if s == "" || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x21 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

// answers is one plain TCP connect with a 1 s timeout. No byte is sent.
func answers(ctx context.Context, ap netip.AddrPort) bool {
	d := net.Dialer{Timeout: time.Second}
	c, err := d.DialContext(ctx, "tcp", ap.String())
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}
