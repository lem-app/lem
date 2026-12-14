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

package resources

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"fmt"
	"io"
	"net"
	"os"
	"sync/atomic"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/internal/loopback/loopbacktest"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func discoverArgs(t *testing.T) (*ecdh.PrivateKey, string) {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k, fmt.Sprintf(`{"reply_key":%q}`, protocol.EncodeBase64URL(k.PublicKey().Bytes()))
}

func openAnswer(t *testing.T, k *ecdh.PrivateKey, key string, o Outcome) wire.AppDiscovery {
	t.Helper()
	if o.State != resource.OpSucceeded || o.Sealed == "" {
		t.Fatalf("app.discover: %+v %v", o, o.Error)
	}
	b, err := protocol.DecodeBase64URL(o.Sealed)
	if err != nil {
		t.Fatal(err)
	}
	pt, err := protocol.OpenDiscovery(k, key, b)
	if err != nil {
		t.Fatal(err)
	}
	d, err := wire.DecodeAppDiscovery(pt)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func listenTitled(t *testing.T, title string) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				buf := make([]byte, 4096)
				_, _ = c.Read(buf)
				body := "<title>" + title + "</title>"
				_, _ = io.WriteString(c, fmt.Sprintf("HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(body), body))
			}()
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port
}

// ownScan is app.discover's scan, loopback.Discover, over the live rows of
// this process's own sockets only (loopbacktest.OwnProc): the namespace's
// whole table lists every test binary's listeners in the container, and a
// scan sends each of them a GET /. The engine's own request must name the
// live tables.
func ownScan(t *testing.T) func(context.Context, loopback.DiscoverRequest) ([]loopback.Discovered, bool, error) {
	return func(ctx context.Context, req loopback.DiscoverRequest) ([]loopback.Discovered, bool, error) {
		if req.ProcRoot != "/proc" || req.GuardProcRoot != "" {
			t.Errorf("app.discover scanned %q (guard %q), want the live /proc", req.ProcRoot, req.GuardProcRoot)
		}
		req.ProcRoot = loopbacktest.OwnProc(t)
		return loopback.Discover(ctx, req)
	}
}

// The owner's app.discover: a sealed answer only the request's key opens,
// listing the test's own listener with its title, leaving out a port that
// is already an app; nothing is recorded as an operation.
func TestAppDiscoverOwner(t *testing.T) {
	// Serial: its scan sends GET / to every listener of the process, other
	// tests' apps among them.
	if _, err := os.Stat("/proc/net/tcp"); err != nil {
		t.Skip("no /proc/net/tcp")
	}
	e := newEnv(t)
	e.selfPID = -1 // the test's listeners are not the engine's own here
	e.discover = ownScan(t)
	e.restart()
	free := listenTitled(t, "Vite App")
	taken := listenTitled(t, "taken")
	e.createApp(taken)
	k, args := discoverArgs(t)
	o := e.op("dk1", resource.OpAppDiscover, machine, args)
	d := openAnswer(t, k, "dk1", o)
	var found *wire.DiscoveredListener
	for i, l := range d.Listeners {
		if l.Port == taken {
			t.Errorf("a port that is already an app is listed: %+v", l)
		}
		if l.Port == free {
			found = &d.Listeners[i]
		}
	}
	if found == nil || found.Foreign || found.Addr != "127.0.0.1" || found.Title != "Vite App" {
		t.Fatalf("own listener: %+v in %+v", found, d)
	}
	other, _ := ecdh.P256().GenerateKey(rand.Reader)
	b, _ := protocol.DecodeBase64URL(o.Sealed)
	if _, err := protocol.OpenDiscovery(other, "dk1", b); err == nil {
		t.Fatal("another key opened the answer")
	}
	if _, err := protocol.OpenDiscovery(k, "dk2", b); err == nil {
		t.Fatal("the answer opened for another operation key")
	}
	// Nothing kept: no operation record, and the same key scans again.
	if o.OpID != "" {
		t.Errorf("app.discover recorded an operation: %q", o.OpID)
	}
	if o2 := e.op("dk1", resource.OpAppDiscover, machine, args); o2.State != resource.OpSucceeded || o2.Sealed == o.Sealed {
		t.Errorf("a resend did not scan again: %+v", o2)
	}
	// With the default self (this process is the engine), its own
	// listeners are left out.
	e.selfPID = 0
	e.restart()
	d = openAnswer(t, k, "dk3", e.op("dk3", resource.OpAppDiscover, machine, args))
	for _, l := range d.Listeners {
		if l.Port == free {
			t.Errorf("the engine's own listener is listed: %+v", l)
		}
	}
}

// app.discover is the owner's alone. A guest's
// grant, even one holding a share and the action, a grant for app.create
// only, a grant for another machine and a target other than this machine
// are all refused before anything is read; a bad reply_key is refused
// before anything is read or dialled. The scan (e.discover) is the only
// thing that reads a table or dials a title server: a refusal never
// reaches it.
func TestAppDiscoverRefused(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	var scans atomic.Int32
	scan := ownScan(t)
	e.discover = func(ctx context.Context, req loopback.DiscoverRequest) ([]loopback.Discovered, bool, error) {
		scans.Add(1)
		return scan(ctx, req)
	}
	e.restart()
	_, args := discoverArgs(t)
	g := e.grant(machine, protocol.ActAppDiscover)
	g.Principal, g.Via = guest, shrA
	refused := func(name string, o Outcome) {
		t.Helper()
		if o.State == resource.OpSucceeded || o.Sealed != "" || o.Error == nil {
			t.Errorf("%s: %+v %v", name, o, o.Error)
		}
	}
	refused("guest", e.apply(g, "g1", resource.OpAppDiscover, machine, args))
	refused("app.create grant", e.apply(e.grant(machine, protocol.ActAppCreate), "g2", resource.OpAppDiscover, machine, args))
	om := e.grant(machine, protocol.ActAppDiscover)
	om.Machine = "m_other"
	refused("other machine", e.apply(om, "g3", resource.OpAppDiscover, machine, args))
	tid := e.createTerminal("t")
	refused("terminal target", e.apply(e.grant(trm(tid), protocol.ActAppDiscover), "g4", resource.OpAppDiscover, trm(tid), args))
	for i, bad := range []string{`{"reply_key":"AAAA"}`, `{}`, fmt.Sprintf(`{"reply_key":%q}`, protocol.EncodeBase64URL(append([]byte{4}, make([]byte, 64)...)))} {
		if o := e.op(fmt.Sprintf("g5-%d", i), resource.OpAppDiscover, machine, bad); o.State == resource.OpSucceeded || o.Sealed != "" {
			t.Errorf("reply_key %s accepted: %+v", bad, o)
		}
	}
	if n := scans.Load(); n != 0 {
		t.Errorf("a refused grant or reply_key scanned %d times, want none", n)
	}
	// The control: a good key scans once.
	if o := e.op("g7", resource.OpAppDiscover, machine, args); o.State != resource.OpSucceeded || scans.Load() != 1 {
		t.Errorf("a good key: %+v, %d scans", o, scans.Load())
	}
}
