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

const (
	ReasonAddress   = "address"
	ReasonTarget    = "target"
	ReasonForeign   = "foreign_listener"
	ReasonNoListen  = "not_listening"
	ReasonProcTable = "proc"
	ReasonProgram   = "program_changed"
)

type GuardError struct {
	Reason   string
	Addr     string
	Listener Listener
}

func (e *GuardError) Error() string { return "loopback guard: " + e.Reason + ": " + e.Addr }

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

// Checked independently before connect: the address is from the literal set {127.0.0.1, ::1},
// never from the row; addr:port equals Target; the listener UID equals the pin. The window
// between this check and connect is accepted.
type Guard struct {
	Target   netip.AddrPort
	Pin      resource.ListenerPin
	ProcRoot string
	Program  func(t Tables, rows []Socket) error
}

func (g Guard) procRoot() string {
	if g.ProcRoot == "" {
		return "/proc"
	}
	return g.ProcRoot
}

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

func (g Guard) Dialer(timeout time.Duration) *net.Dialer {
	return &net.Dialer{Timeout: timeout, Control: g.Control}
}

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
