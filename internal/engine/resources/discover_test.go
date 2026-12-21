// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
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

// The list, as the reply the browser opens will carry it.
func openAnswer(t *testing.T, o Outcome) wire.AppDiscovery {
	t.Helper()
	if o.State != resource.OpSucceeded || o.Discovery == nil {
		t.Fatalf("app.discover: %+v %v", o, o.Error)
	}
	if r := o.Reply(); r.Discovery != o.Discovery {
		t.Fatal("the reply does not carry the list")
	}
	return *o.Discovery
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

// Only this process's own sockets: the namespace's table lists every test
// binary's listeners, and a scan sends each of them a GET /.
func ownScan(t *testing.T) func(context.Context, loopback.DiscoverRequest) ([]loopback.Discovered, bool, error) {
	return func(ctx context.Context, req loopback.DiscoverRequest) ([]loopback.Discovered, bool, error) {
		if req.ProcRoot != "/proc" || req.GuardProcRoot != "" {
			t.Errorf("app.discover scanned %q (guard %q), want the live /proc", req.ProcRoot, req.GuardProcRoot)
		}
		req.ProcRoot = loopbacktest.OwnProc(t)
		return loopback.Discover(ctx, req)
	}
}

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
	o := e.op("dk1", resource.OpAppDiscover, machine, `{}`)
	d := openAnswer(t, o)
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
	if o.OpID != "" {
		t.Errorf("app.discover recorded an operation: %q", o.OpID)
	}
	scanned := 0
	e.discover = func(ctx context.Context, req loopback.DiscoverRequest) ([]loopback.Discovered, bool, error) {
		scanned++
		return ownScan(t)(ctx, req)
	}
	e.restart()
	if o2 := e.op("dk1", resource.OpAppDiscover, machine, `{}`); o2.State != resource.OpSucceeded || scanned != 1 {
		t.Errorf("a resend did not scan again: %+v", o2)
	}
	// With the default self (this process is the engine), its own
	// listeners are left out.
	e.selfPID = 0
	e.restart()
	e.discover = ownScan(t)
	e.restart()
	d = openAnswer(t, e.op("dk3", resource.OpAppDiscover, machine, `{}`))
	for _, l := range d.Listeners {
		if l.Port == free {
			t.Errorf("the engine's own listener is listed: %+v", l)
		}
	}
}

// The scan (e.discover) is the only thing that reads a table or dials a
// title server: a refusal never reaches it.
func TestAppDiscoverRefused(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	var scans atomic.Int32
	scan := ownScan(t)
	e.discover = func(ctx context.Context, req loopback.DiscoverRequest) ([]loopback.Discovered, bool, error) {
		scans.Add(1)
		return scan(ctx, req)
	}
	e.restart()
	args := `{}`
	g := e.grant(machine, protocol.ActAppDiscover)
	g.Principal, g.Via = guest, shrA
	refused := func(name string, o Outcome) {
		t.Helper()
		if o.State == resource.OpSucceeded || o.Discovery != nil || o.Error == nil {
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
	// The old form, with a key to seal the list to: the reply is sealed now, and args are empty.
	if o := e.op("g5", resource.OpAppDiscover, machine, fmt.Sprintf(`{"reply_key":%q}`, protocol.EncodeBase64URL(make([]byte, 65)))); o.State == resource.OpSucceeded {
		t.Errorf("app.discover with args accepted: %+v", o)
	}
	if n := scans.Load(); n != 0 {
		t.Errorf("a refused grant or args scanned %d times, want none", n)
	}
	// The control: the owner's own scans once.
	if o := e.op("g7", resource.OpAppDiscover, machine, args); o.State != resource.OpSucceeded || scans.Load() != 1 {
		t.Errorf("the owner's: %+v, %d scans", o, scans.Load())
	}
}
