// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package opener

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strconv"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Back is where a sign-in that ends on the machine returns to.
type Back interface {
	// Takes says whether the sign-in may have ended on address.
	Takes(address string) bool
	// Give gives the program an address it Takes, and says whether the program took it.
	Give(ctx context.Context, address string) bool
}

// Return is the one place a sign-in's answer goes: the process that asked for the sign-in, or one
// above it in its terminal, at the port it had for the answer when it asked.
type Return struct {
	to wire.OpenReturn
	at netip.AddrPort
	p  peer.Process
	k  *peer.Kernel
}

var errNotHeld = errors.New("opener: the port is no longer the program's")

// returnTo is nil where p takes no connections at to.
func returnTo(k *peer.Kernel, p peer.Process, to wire.OpenReturn) *Return {
	for _, addr := range []string{"127.0.0.1", "::1"} {
		at := netip.AddrPortFrom(netip.MustParseAddr(addr), to.Port)
		if to.Host != "localhost" && to.Host+":"+strconv.Itoa(int(to.Port)) != at.String() {
			continue
		}
		if r := (&Return{to: to, at: at, p: p, k: k}); r.held() {
			return r
		}
	}
	return nil
}

func (r *Return) held() bool {
	_, start, ok := r.k.Status(r.p.PID)
	return ok && start == r.p.Start && loopback.HeldBy(r.p.PID, r.at)
}

func (r *Return) Takes(address string) bool { return r.to.Takes(address) }

// Give makes the one request the browser would have made on the machine itself. What the program
// answers is not read but for its status, and where it leads is not followed.
func (r *Return) Give(ctx context.Context, address string) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return false
	}
	resp, err := (&http.Transport{DisableKeepAlives: true, DialContext: r.dial}).RoundTrip(req)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode < http.StatusBadRequest
}

// dial asks whose the port is before it connects, so that no other program is, and once it has,
// so that one that took the port in between is told nothing.
func (r *Return) dial(ctx context.Context, _, _ string) (net.Conn, error) {
	if !r.held() {
		return nil, errNotHeld
	}
	c, err := new(net.Dialer).DialContext(ctx, "tcp", r.at.String())
	if err != nil {
		return nil, err
	}
	if !r.held() {
		_ = c.Close()
		return nil, errNotHeld
	}
	return c, nil
}
