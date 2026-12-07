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
	"errors"
	"net"
	"net/netip"
	"syscall"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// Guard refusal reasons.
const (
	ReasonAddress   = "address"          // not 127.0.0.1 or ::1
	ReasonTarget    = "target"           // not exactly the route's address and port
	ReasonForeign   = "foreign_listener" // listener UID differs from the pin, or ambiguous
	ReasonNoListen  = "not_listening"    // a UID is pinned and no listener row matches
	ReasonProcTable = "proc"             // the listener tables could not be read
	// ReasonProgram is a guest's dial refused by Guard.Program: the port is
	// served by a program other than the one pinned for guests, or the
	// program could not be told (ADR-0013 §5.2).
	ReasonProgram = "program_changed"
)

// GuardError is a dial the guard refused before connect.
type GuardError struct {
	Reason   string
	Addr     string
	Listener Listener
}

func (e *GuardError) Error() string { return "loopback guard: " + e.Reason + ": " + e.Addr }

// AsResourceError maps a dial error to the §7 taxonomy.
func AsResourceError(err error) *resource.Error {
	var ge *GuardError
	if errors.As(err, &ge) {
		switch ge.Reason {
		case ReasonForeign:
			return resource.Errorf(resource.ErrForeignListener, "the port is held by another user", ge.Error())
		case ReasonNoListen:
			return resource.Errorf(resource.ErrUnavailable, "nothing is listening on the app's port", ge.Error())
		case ReasonProcTable:
			return resource.Errorf(resource.ErrInternal, "listener check failed", ge.Error())
		case ReasonProgram:
			return resource.AppChanged()
		}
		return resource.Errorf(resource.ErrNotResolvable, "upstream is not resolvable", ge.Error())
	}
	return resource.Errorf(resource.ErrUnavailable, "app upstream is unreachable", err.Error())
}

// Guard is the §4.2 dial-time guard. Every upstream dial goes through a
// net.Dialer whose Control is Guard.Control, which independently requires,
// before connect:
//
//  1. the address is in the literal set {127.0.0.1, ::1}, not read from
//     the row, so a tampered row still cannot reach another host;
//  2. addr:port equals Target exactly, so an in-process re-pointing is
//     refused;
//  3. the listener UID from /proc/net/tcp*, or pcblist_n on darwin
//     (ReadTables, FindListener), equals the pin; with the "none" pin, no
//     listener row may match;
//  4. for a guest's dial (ADR-0013 §5.2), Program, given the same tables
//     and the listener's rows, accepts the program that serves them.
//
// The window between this check and connect is accepted (§4.2).
type Guard struct {
	Target   netip.AddrPort
	Pin      resource.ListenerPin
	ProcRoot string // "/proc" (on darwin: pcblist_n) when empty
	// Program, when set (a guest's transport), is check 4: called at each
	// dial once checks 1-3 passed, with the tables read for them and the
	// rows of the listener that will take the connection; an error refuses
	// the dial (ReasonProgram).
	Program func(t Tables, rows []Socket) error
}

func (g Guard) procRoot() string {
	if g.ProcRoot == "" {
		return "/proc"
	}
	return g.ProcRoot
}

// Control is the net.Dialer Control function.
func (g Guard) Control(_, address string, _ syscall.RawConn) error {
	ap, err := netip.ParseAddrPort(address)
	if err != nil || !resource.IsLoopbackLiteral(ap.Addr()) {
		return &GuardError{Reason: ReasonAddress, Addr: address}
	}
	if ap != g.Target {
		return &GuardError{Reason: ReasonTarget, Addr: address}
	}
	t, err := ReadTables(g.procRoot())
	if err != nil {
		return &GuardError{Reason: ReasonProcTable, Addr: address}
	}
	l, rows := findListener(t, ap)
	if err := g.checkListener(l, address); err != nil {
		return err
	}
	if g.Program != nil {
		if err := g.Program(t, rows); err != nil {
			return &GuardError{Reason: ReasonProgram, Addr: address, Listener: l}
		}
	}
	return nil
}

func (g Guard) checkListener(l Listener, address string) error {
	if g.Pin.None {
		if l.Found {
			return &GuardError{Reason: ReasonForeign, Addr: address, Listener: l}
		}
		return nil
	}
	if !l.Found {
		return &GuardError{Reason: ReasonNoListen, Addr: address}
	}
	if l.Ambiguous || l.UID != g.Pin.UID {
		return &GuardError{Reason: ReasonForeign, Addr: address, Listener: l}
	}
	return nil
}

// Dialer returns a dialer bound to the guard.
func (g Guard) Dialer(timeout time.Duration) *net.Dialer {
	return &net.Dialer{Timeout: timeout, Control: g.Control}
}

// Probe is the reachability probe (§3.3): one guarded TCP connect with a
// 1 s timeout, closed at once.
func (g Guard) Probe(ctx context.Context) resource.AppReachability {
	c, err := g.Dialer(time.Second).DialContext(ctx, "tcp", g.Target.String())
	if err == nil {
		_ = c.Close()
		return resource.AppReachable
	}
	var ge *GuardError
	if errors.As(err, &ge) && ge.Reason == ReasonForeign {
		return resource.AppForeignListener
	}
	return resource.AppUnreachable
}
