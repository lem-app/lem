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
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Sharing apps, the resource side: the program pin and the
// hold, repin, the pools per principal, presence, and the engine's own end
// of a revoked or expired share.

// portApp is an app on a fixed loopback port that can be restarted, as a
// new listening socket, on the same port. "/" answers ok, "/ws" is a
// WebSocket echo, "/sse" streams until the client goes. Every request's
// client address is recorded (its TCP connection).
type portApp struct {
	t    *testing.T
	port int
	hold int // the socket that keeps port this app's (reservePort)
	mu   sync.Mutex
	srv  *http.Server
	ln   net.Listener
	from map[string]string // path -> client addresses, in order
}

func newPortApp(t *testing.T) *portApp {
	a := &portApp{t: t, from: map[string]string{}}
	a.port, a.hold = reservePort(t)
	t.Cleanup(func() { _ = syscall.Close(a.hold) })
	a.start()
	t.Cleanup(a.stop)
	return a
}

// reservePort binds a loopback TCP socket that never listens and returns
// its port and descriptor. While it is open no other socket can take the
// port, so a restart (or a start after a stop) listens on it again without
// it having been free in between, when any other test's listener or
// outgoing connection could have been given it. Not listening, it accepts
// nothing and is in no listener table: the port reads as nothing listening
// until start. The app's listeners share the port with it by SO_REUSEPORT,
// set on every socket of the port.
func reservePort(t *testing.T) (port, fd int) {
	t.Helper()
	// Under ForkLock, as the net package does without SOCK_CLOEXEC: no
	// child is forked between the socket and its close-on-exec.
	syscall.ForkLock.RLock()
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err == nil {
		syscall.CloseOnExec(fd)
	}
	syscall.ForkLock.RUnlock()
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, unix.SO_REUSEPORT, 1); err != nil {
		_ = syscall.Close(fd)
		t.Fatal(err)
	}
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		_ = syscall.Close(fd)
		t.Fatal(err)
	}
	sa, err := syscall.Getsockname(fd)
	if err != nil {
		_ = syscall.Close(fd)
		t.Fatal(err)
	}
	return sa.(*syscall.SockaddrInet4).Port, fd
}

// reusePort sets SO_REUSEPORT on a listener before its bind (reservePort).
var reusePort = net.ListenConfig{Control: func(_, _ string, c syscall.RawConn) error {
	var serr error
	if err := c.Control(func(fd uintptr) {
		serr = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, unix.SO_REUSEPORT, 1)
	}); err != nil {
		return err
	}
	return serr
}}

func (a *portApp) start() {
	a.t.Helper()
	ln, err := reusePort.Listen(context.Background(), "tcp4", "127.0.0.1:"+strconv.Itoa(a.port))
	if err != nil {
		a.t.Fatal(err)
	}
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a.mu.Lock()
		a.from[r.URL.Path] += r.RemoteAddr + " "
		a.mu.Unlock()
		switch r.URL.Path {
		case "/ws":
			c, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer c.Close()
			for {
				mt, b, err := c.ReadMessage()
				if err != nil {
					return
				}
				_ = c.WriteMessage(mt, b)
			}
		case "/sse":
			w.Header().Set("Content-Type", "text/event-stream")
			for {
				if _, err := w.Write([]byte("data: tick\n\n")); err != nil {
					return
				}
				w.(http.Flusher).Flush()
				select {
				case <-r.Context().Done():
					return
				case <-time.After(50 * time.Millisecond):
				}
			}
		default:
			_, _ = w.Write([]byte("ok"))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	a.mu.Lock()
	a.srv, a.ln = srv, ln
	a.mu.Unlock()
}

// stop closes the listener, and the idle connections (not a hijacked
// WebSocket), and returns once the port refuses a dial. It closes the
// listener itself: Serve may not have taken it yet, and srv.Close closes
// only the listeners Serve has. And a process another test forks holds a
// copy of every descriptor until it execs, the listener's among them,
// which keeps the socket listening until then.
func (a *portApp) stop() {
	a.t.Helper()
	a.mu.Lock()
	_ = a.srv.Close()
	_ = a.ln.Close()
	a.mu.Unlock()
	addr := "127.0.0.1:" + strconv.Itoa(a.port)
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		c, err := net.DialTimeout("tcp4", addr, time.Second)
		if errors.Is(err, syscall.ECONNREFUSED) {
			return
		}
		if err == nil {
			_ = c.Close()
		}
		if time.Now().After(deadline) {
			a.t.Fatalf("port %d still takes connections after its listener closed (%v)", a.port, err)
		}
	}
}

// restart closes the listener (and the idle connections; not a hijacked
// WebSocket) and listens again on the same port: a new listening socket.
func (a *portApp) restart() {
	a.t.Helper()
	a.stop()
	a.start()
}

func (a *portApp) clients(path string) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.from[path]
}

// grantApp runs the owner's share.grant of app id to the guest, "Can use",
// for life from CP now; extra is more args (`,"repin":true`).
func (e *env) grantApp(shareID, id string, life time.Duration, extra string) Outcome {
	e.t.Helper()
	args := fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":%q},"role":%q,"not_after":%d%s}`,
		shareID, guest.Subject, protocol.RoleAppUser, e.now().Add(life).UnixMilli(), extra)
	return e.op(randomID(), resource.OpShareGrant, app(id), args)
}

// programs stands in for the process scan (hooks.resolveProgram): the
// program serving any port is the current one; resolves are counted. Every
// guest stream open checks the program (hooks.everyCheck), so that a test
// sees a change at once; the rate limit has its own test
// (TestAppProgramCheckRate).
type programs struct {
	cur      atomic.Pointer[[32]byte]
	fail     atomic.Bool
	resolves atomic.Int32
}

var progA, progB = [32]byte{'A'}, [32]byte{'B'}

func (e *env) fakePrograms(start [32]byte) *programs {
	p := &programs{}
	p.cur.Store(&start)
	e.m.hooks.everyCheck = true
	e.m.hooks.resolveProgram = func(loopback.Tables, string, uint32, []loopback.Socket) ([32]byte, error) {
		p.resolves.Add(1)
		if p.fail.Load() {
			return [32]byte{}, loopback.ErrNoProgram
		}
		return *p.cur.Load(), nil
	}
	return p
}

func (p *programs) set(d [32]byte) { p.cur.Store(&d) }

// fetch opens a stream as l and GETs path on it.
func (e *env) fetch(l lease, id, path string) error {
	u, err := e.m.openApp(context.Background(), l, app(id), netip.Addr{})
	if err != nil {
		return err
	}
	defer u.Close()
	return get(u, path)
}

func get(u *loopback.Upstream, path string) error {
	req, _ := http.NewRequest("GET", "http://ignored.example"+path, nil)
	resp, err := u.RoundTrip(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.Body.Close()
}

func (e *env) shareOf(id string) state.Share {
	e.t.Helper()
	st := e.m.cfg.Store.Snapshot()
	i := st.FindShare(id)
	if i < 0 {
		e.t.Fatalf("no share %s", id)
	}
	return st.Shares[i]
}

func (e *env) held(shareID string) string {
	snap, _ := e.m.Snapshot()
	for _, g := range snap.Grants {
		if g.ID == shareID {
			return g.Held
		}
	}
	return "no grant"
}

// An app share pins, for its guests, the program serving the port
// when it was granted. Another program on the port refuses the guest
// "app changed" and holds the grant (inventory_seq bumped, held reported);
// the owner is untouched. The pinned program back clears the hold; so
// does the owner's repin, which requires the share's exact values and
// changes nothing else. One resolve per listening socket.
func TestAppShareProgramPin(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newPortApp(t)
	id := e.createApp(web.port)
	progs := e.fakePrograms(progA)
	if o := e.grantApp(shrA, id, time.Hour, `,"display":"A Guest"`); o.State != resource.OpSucceeded {
		t.Fatalf("share.grant: %+v %v", o, o.Error)
	}
	sh := e.shareOf(shrA)
	if sh.Program == nil || sh.Program.State != state.PinProgram || sh.Display != "" {
		t.Fatalf("app share: pin %+v display %q", sh.Program, sh.Display)
	}
	if s := stateSchema(t, e.dir); s != "3" {
		t.Fatalf("schema with an app share: %s", s)
	}
	gl := e.guestLease(guest, shrA, app(id), protocol.ActAppOpen)
	ol := e.lease(app(id), protocol.ActAppOpen)
	for i := 0; i < 5; i++ {
		if err := e.fetch(gl, id, "/"); err != nil {
			t.Fatalf("the guest, pinned program: %v", err)
		}
	}
	if n := progs.resolves.Load(); n != 1 {
		t.Fatalf("%d resolves for one listening socket", n)
	}
	if h := e.held(shrA); h != "" {
		t.Fatalf("held %q", h)
	}

	// An upstream the guest opened before the program changed: its next
	// request dials, and the dial's own check refuses it.
	u, err := e.m.openApp(context.Background(), gl, app(id), netip.Addr{})
	if err != nil {
		t.Fatal(err)
	}
	progs.set(progB)
	web.restart()
	seq0 := e.seq()
	// Refused "app changed", or cancelled by the hold's own sweep of the
	// guest's streams if it came first: never served.
	if err := get(u, "/"); err == nil || (!resource.IsAppChanged(err) && e.held(shrA) != wire.HeldListenerChanged) {
		t.Fatalf("a guest's dial to another program: %v", err)
	}
	if h := e.held(shrA); h != wire.HeldListenerChanged || e.seq() <= seq0 {
		t.Fatalf("held %q, seq %d -> %d", h, seq0, e.seq())
	}
	if err := e.fetch(gl, id, "/"); !resource.IsAppChanged(err) {
		t.Fatalf("a held guest's stream: %v", err)
	}
	if err := e.fetch(ol, id, "/"); err != nil {
		t.Fatalf("the owner, another program: %v", err)
	}
	// The control removed: the guest is served another program.
	e.m.hooks.noProgramPin = true
	if err := e.fetch(gl, id, "/"); err != nil {
		t.Fatalf("without the pin: %v", err)
	}
	e.m.hooks.noProgramPin = false

	// The pinned program is back: served again, the hold clears.
	progs.set(progA)
	web.restart()
	if err := e.fetch(gl, id, "/"); err != nil {
		t.Fatalf("the pinned program back: %v", err)
	}
	if h := e.held(shrA); h != "" {
		t.Fatalf("held %q with the pinned program back", h)
	}

	// Another program again; repin with any other value changes nothing.
	progs.set(progB)
	web.restart()
	if err := e.fetch(gl, id, "/"); !resource.IsAppChanged(err) {
		t.Fatalf("%v", err)
	}
	before := e.shareOf(shrA)
	for name, o := range map[string]Outcome{
		"not_after": e.grantApp(shrA, id, 2*time.Hour, `,"repin":true`),
		"grant_id":  e.grantApp(shrB, id, time.Hour, `,"repin":true`),
	} {
		if o.State != resource.OpFailed || o.Error == nil || o.Error.Code != resource.ErrInvalidArgument {
			t.Fatalf("repin with another %s: %+v", name, o)
		}
	}
	if after := e.shareOf(shrA); !after.NotAfter.Equal(before.NotAfter) || *after.Program != *before.Program {
		t.Fatalf("a refused repin changed the share: %+v -> %+v", before, after)
	}
	if st := e.m.cfg.Store.Snapshot(); st.FindShare(shrB) >= 0 {
		t.Fatal("a repin added a share")
	}
	if e.held(shrA) != wire.HeldListenerChanged {
		t.Fatal("a refused repin cleared the hold")
	}
	// The owner's Continue sharing: the program serving the port now.
	if o := e.grantApp(shrA, id, time.Hour, `,"repin":true`); o.State != resource.OpSucceeded {
		t.Fatalf("repin: %+v %v", o, o.Error)
	}
	if h := e.held(shrA); h != "" {
		t.Fatalf("held %q after repin", h)
	}
	if after := e.shareOf(shrA); !after.NotAfter.Equal(before.NotAfter) || *after.Program == *before.Program {
		t.Fatalf("repin: %+v -> %+v", before, after)
	}
	if err := e.fetch(gl, id, "/"); err != nil {
		t.Fatalf("after repin: %v", err)
	}
	// A renewal keeps the pin.
	pin := *e.shareOf(shrA).Program
	if o := e.grantApp(shrA, id, 2*time.Hour, ""); o.State != resource.OpSucceeded || *e.shareOf(shrA).Program != pin {
		t.Fatalf("renewal: %+v, pin %+v -> %+v", o, pin, e.shareOf(shrA).Program)
	}
	// Repin is an app share's only.
	tid := e.createTerminal("t")
	args := fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":%q},"role":"terminal.viewer","not_after":%d,"repin":true}`,
		shrB, guest.Subject, e.now().Add(time.Hour).UnixMilli())
	if o := e.op(randomID(), resource.OpShareGrant, trm(tid), args); o.State != resource.OpFailed {
		t.Fatalf("repin of a terminal share: %+v", o)
	}
}

func (e *env) seq() uint64 { snap, _ := e.m.Snapshot(); return snap.Seq }

// A resolve that cannot tell the program holds the grant (fail closed).
// An app with nothing to pin at share.grant (not running, or its program
// cannot be told) is not shared: unavailable, retryable, no share kept,
// so no pin is ever taken later at a guest's dial; once it runs, the grant
// pins its program.
func TestAppSharePinFailsClosed(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newPortApp(t)
	id := e.createApp(web.port)
	progs := e.fakePrograms(progA)
	if o := e.grantApp(shrA, id, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("share.grant: %+v %v", o, o.Error)
	}
	gl := e.guestLease(guest, shrA, app(id), protocol.ActAppOpen)
	progs.fail.Store(true)
	web.restart()
	if err := e.fetch(gl, id, "/"); !resource.IsAppChanged(err) || e.held(shrA) != wire.HeldListenerChanged {
		t.Fatalf("a program that cannot be told: %v, held %q", err, e.held(shrA))
	}

	// Nothing to pin at share.grant: refused unavailable, nothing kept.
	e2 := newEnv(t)
	web2 := newPortApp(t)
	id2 := e2.createApp(web2.port)
	progs2 := e2.fakePrograms(progA)
	web2.stop()
	refused := func(what string) {
		t.Helper()
		o := e2.grantApp(shrA, id2, time.Hour, "")
		if o.State != resource.OpFailed || o.Error == nil || o.Error.Code != resource.ErrUnavailable || !o.Error.Retryable {
			t.Fatalf("share.grant with %s: %+v %v", what, o, o.Error)
		}
		if st := e2.m.cfg.Store.Snapshot(); st.FindShare(shrA) >= 0 {
			t.Fatalf("a share kept with %s: %+v", what, e2.shareOf(shrA).Program)
		}
	}
	refused("nothing listening")
	web2.start()
	progs2.fail.Store(true)
	refused("a program that cannot be told")
	progs2.fail.Store(false)
	web2.restart() // a failed resolve is kept progRetry for its socket
	if o := e2.grantApp(shrA, id2, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("share.grant, the app running: %+v %v", o, o.Error)
	}
	if p := e2.shareOf(shrA).Program; p == nil || p.State != state.PinProgram {
		t.Fatalf("pin of a running app: %+v", p)
	}
	// A renewal keeps the pin, and needs no running app.
	web2.stop()
	if o := e2.grantApp(shrA, id2, 2*time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("renewal, the app stopped: %+v %v", o, o.Error)
	}
	// A repin with nothing to pin is refused and keeps the old pin.
	pin := *e2.shareOf(shrA).Program
	o := e2.grantApp(shrA, id2, 2*time.Hour, `,"repin":true`)
	if o.State != resource.OpFailed || o.Error == nil || o.Error.Code != resource.ErrUnavailable || *e2.shareOf(shrA).Program != pin {
		t.Fatalf("repin with nothing listening: %+v, pin %+v", o, e2.shareOf(shrA).Program)
	}
}

// A guest's requests do not drive a read of the
// system's TCP tables each: at a stream open, at most once per second per
// app; every new upstream connection is still checked at its dial, and a
// held grant is still refused within the second. Without the limit (the
// control removed), every request reads the tables.
func TestAppProgramCheckRate(t *testing.T) {
	parallel(t)
	for _, removed := range []bool{false, true} {
		e := newEnv(t)
		web := newPortApp(t)
		id := e.createApp(web.port)
		progs := e.fakePrograms(progA)
		e.m.hooks.everyCheck = removed
		var reads atomic.Int32
		e.m.hooks.onTables = func() { reads.Add(1) }
		if o := e.grantApp(shrA, id, time.Hour, ""); o.State != resource.OpSucceeded {
			t.Fatalf("share.grant: %+v %v", o, o.Error)
		}
		gl := e.guestLease(guest, shrA, app(id), protocol.ActAppOpen)
		reads.Store(0)
		start := time.Now()
		for i := 0; i < 20; i++ {
			if err := e.fetch(gl, id, "/"); err != nil {
				t.Fatal(err)
			}
		}
		n := reads.Load()
		if removed {
			if n < 20 {
				t.Fatalf("precondition: %d table reads for 20 requests without the limit", n)
			}
			continue
		}
		if limit := int32(time.Since(start)/time.Second) + 1; n > limit {
			t.Fatalf("%d table reads for 20 guest requests in %v", n, time.Since(start))
		}
		// Within the second: a new connection to another program is
		// refused at its dial, and the held grant on the next open.
		progs.set(progB)
		web.restart()
		// The refused dial holds the grant, whose sweep may cancel this very
		// stream first: refused either way, never served.
		if err := e.fetch(gl, id, "/"); err == nil || e.held(shrA) != wire.HeldListenerChanged {
			t.Fatalf("a new connection to another program within the limit: %v, held %q", err, e.held(shrA))
		}
		if err := e.fetch(gl, id, "/"); !resource.IsAppChanged(err) {
			t.Fatalf("a held grant within the limit: %v", err)
		}
	}
}

// A guest's requests never ride a connection the
// owner's opened, and the guest's own are reused; with one pool per app
// (the control removed) they do.
func TestAppPoolsPerPrincipal(t *testing.T) {
	parallel(t)
	for _, removed := range []bool{false, true} {
		e := newEnv(t)
		web := newPortApp(t)
		id := e.createApp(web.port)
		e.fakePrograms(progA)
		e.m.hooks.onePool = removed
		if o := e.grantApp(shrA, id, time.Hour, ""); o.State != resource.OpSucceeded {
			t.Fatalf("share.grant: %+v %v", o, o.Error)
		}
		gl := e.guestLease(guest, shrA, app(id), protocol.ActAppOpen)
		ol := e.lease(app(id), protocol.ActAppOpen)
		for _, x := range []struct {
			l    lease
			path string
		}{{ol, "/owner"}, {gl, "/guest"}, {ol, "/owner"}, {gl, "/guest"}} {
			if err := e.fetch(x.l, id, x.path); err != nil {
				t.Fatal(err)
			}
		}
		owners, guests := fieldsOf(web.clients("/owner")), fieldsOf(web.clients("/guest"))
		shared := false
		for _, o := range owners {
			for _, g := range guests {
				shared = shared || o == g
			}
		}
		if removed {
			if !shared {
				t.Fatal("precondition: one pool did not reuse the owner's connection")
			}
			continue
		}
		if shared {
			t.Fatalf("a guest's request rode the owner's connection: owner %v guest %v", owners, guests)
		}
		if owners[0] != owners[1] || guests[0] != guests[1] {
			t.Fatalf("a principal's own connections were not reused: owner %v guest %v", owners, guests)
		}
	}
}

func fieldsOf(s string) []string { return strings.Fields(s) }

// Revocation and expiry end the guest's open
// response, WebSocket and upload on the engine's side, whatever the lease
// says, and leave the owner's; without that control, they stay open.
func TestAppShareEndClosesGuestStreams(t *testing.T) {
	parallel(t)
	for _, tc := range []struct {
		name    string
		removed bool
		end     func(e *env)
	}{
		{"revoked", false, func(e *env) { _ = e.m.RevokeShares([]string{shrA}, e.now()) }},
		{"expired", false, func(e *env) { e.setNow(e.now().Add(2 * time.Hour)); e.m.pruneExpiredShares() }},
		{"revoked, the control removed", true, func(e *env) { _ = e.m.RevokeShares([]string{shrA}, e.now()) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			web := newPortApp(t)
			id := e.createApp(web.port)
			e.fakePrograms(progA)
			e.m.hooks.noRevokeClose = tc.removed
			if o := e.grantApp(shrA, id, time.Hour, ""); o.State != resource.OpSucceeded {
				t.Fatalf("share.grant: %+v %v", o, o.Error)
			}
			gl := e.guestLease(guest, shrA, app(id), protocol.ActAppOpen)
			ol := e.lease(app(id), protocol.ActAppOpen)
			open := func(l lease) (*loopback.Upstream, *websocket.Conn, io.ReadCloser) {
				u, err := e.m.openApp(context.Background(), l, app(id), netip.Addr{})
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = u.Close() })
				ws, _, err := u.DialWebSocket(context.Background(), "/ws", "", nil)
				if err != nil {
					t.Fatal(err)
				}
				u2, err := e.m.openApp(context.Background(), l, app(id), netip.Addr{})
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = u2.Close() })
				req, _ := http.NewRequest("GET", "http://x/sse", nil)
				resp, err := u2.RoundTrip(req)
				if err != nil {
					t.Fatal(err)
				}
				return u, ws, resp.Body
			}
			gu, gws, gsse := open(gl)
			ou, ows, osse := open(ol)
			sseEnded := make(chan struct{})
			go func() { _, _ = io.Copy(io.Discard, gsse); close(sseEnded) }()
			wsEnded := make(chan struct{})
			go func() {
				for {
					if _, _, err := gws.ReadMessage(); err != nil {
						close(wsEnded)
						return
					}
				}
			}()
			tc.end(e)
			closed := func() bool {
				for _, c := range []<-chan struct{}{gu.Done(), sseEnded, wsEnded} {
					select {
					case <-c:
					default:
						return false
					}
				}
				return true
			}
			if tc.removed {
				// The attack the control stops: with the lease left to
				// end, the guest's streams stay up.
				time.Sleep(time.Second)
				if closed() {
					t.Fatal("precondition: the guest's streams were closed without the control")
				}
				return
			}
			if !tmuxtest.Eventually(5*time.Second, closed) {
				t.Fatal("the guest's WebSocket and response outlived the share")
			}
			select {
			case <-ou.Done():
				t.Fatal("the owner's stream was closed with the guest's share")
			default:
			}
			if err := ows.WriteMessage(websocket.TextMessage, []byte("y")); err != nil {
				t.Fatalf("the owner's WebSocket: %v", err)
			}
			if _, b, err := ows.ReadMessage(); err != nil || string(b) != "y" {
				t.Fatalf("the owner's WebSocket: %q %v", b, err)
			}
			buf := make([]byte, 16)
			if _, err := osse.Read(buf); err != nil {
				t.Fatalf("the owner's response: %v", err)
			}
		})
	}
}

// A held grant's guest WebSockets to the old program are closed; the
// owner's stay.
func TestHeldClosesGuestWebSockets(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newPortApp(t)
	id := e.createApp(web.port)
	progs := e.fakePrograms(progA)
	if o := e.grantApp(shrA, id, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("share.grant: %+v %v", o, o.Error)
	}
	gl := e.guestLease(guest, shrA, app(id), protocol.ActAppOpen)
	ol := e.lease(app(id), protocol.ActAppOpen)
	ws := func(l lease) (*loopback.Upstream, *websocket.Conn) {
		u, err := e.m.openApp(context.Background(), l, app(id), netip.Addr{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = u.Close() })
		c, _, err := u.DialWebSocket(context.Background(), "/ws", "", nil)
		if err != nil {
			t.Fatal(err)
		}
		return u, c
	}
	gu, _ := ws(gl)
	ou, oc := ws(ol)
	progs.set(progB)
	web.restart() // the WebSockets, hijacked, stay up
	if err := e.fetch(gl, id, "/"); !resource.IsAppChanged(err) {
		t.Fatalf("precondition: %v", err)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		select {
		case <-gu.Done():
			return true
		default:
			return false
		}
	}) {
		t.Fatal("a held guest's WebSocket to the old program stayed open")
	}
	select {
	case <-ou.Done():
		t.Fatal("the owner's WebSocket was closed")
	default:
	}
	if err := oc.WriteMessage(websocket.TextMessage, []byte("y")); err != nil {
		t.Fatal(err)
	}
	if _, b, err := oc.ReadMessage(); err != nil || string(b) != "y" {
		t.Fatalf("the owner's WebSocket: %q %v", b, err)
	}
}

// An app's guest is admitted only while the control session is at
// version 4; below it, as if the app did not exist. The owner is not
// affected. share.grant on an app below 4 is invalid_argument.
func TestAppGuestOnlyAtVersionFour(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newPortApp(t)
	id := e.createApp(web.port)
	e.fakePrograms(progA)
	if o := e.grantApp(shrA, id, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("share.grant: %+v %v", o, o.Error)
	}
	gl := e.guestLease(guest, shrA, app(id), protocol.ActAppOpen)
	if err := e.fetch(gl, id, "/"); err != nil {
		t.Fatalf("at v4: %v", err)
	}
	e.belowV4.Store(true)
	if err := e.fetch(gl, id, "/"); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("an app guest below v4: %v", err)
	}
	if err := e.fetch(e.lease(app(id), protocol.ActAppOpen), id, "/"); err != nil {
		t.Fatalf("the owner below v4: %v", err)
	}
	args := fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":%q},"role":"app.user","not_after":%d}`,
		shrB, guest.Subject, e.now().Add(time.Hour).UnixMilli())
	raw, req := doc(t, randomID(), resource.OpShareGrant, app(id), args)
	o := e.m.applyOperation(context.Background(), e.grant(app(id), protocol.ActShareGrant), raw, req, wire.VersionDiscovery, nil)
	if o.State != resource.OpFailed || o.Error == nil || o.Error.Code != resource.ErrInvalidArgument {
		t.Fatalf("share.grant on an app at v3: %+v", o)
	}
}

// The stream-open check's limit is per app and share,
// so one guest's requests never stand in for another's check. Two held
// guests of one app, the pinned program back: the first guest's request
// checks and is served, and the second's, right after, is checked on its
// own clock and served too. With one limit per app (the control removed),
// the second is still refused "app changed".
func TestAppProgramCheckRatePerShare(t *testing.T) {
	parallel(t)
	for _, removed := range []bool{false, true} {
		e := newEnv(t)
		web := newPortApp(t)
		id := e.createApp(web.port)
		progs := e.fakePrograms(progA)
		e.m.hooks.everyCheck = false
		e.m.hooks.appRateKey = removed
		for _, s := range []string{shrA, shrB} {
			if o := e.grantApp(s, id, time.Hour, ""); o.State != resource.OpSucceeded {
				t.Fatalf("share.grant %s: %+v %v", s, o, o.Error)
			}
		}
		x := e.guestLease(guest, shrA, app(id), protocol.ActAppOpen)
		y := e.guestLease(guest, shrB, app(id), protocol.ActAppOpen)
		progs.set(progB)
		web.restart()
		for _, l := range []lease{x, y} {
			_ = e.fetch(l, id, "/")
		}
		if e.held(shrA) != wire.HeldListenerChanged || e.held(shrB) != wire.HeldListenerChanged {
			t.Fatalf("precondition: held %q %q", e.held(shrA), e.held(shrB))
		}
		time.Sleep(checkEvery + 100*time.Millisecond)
		progs.set(progA)
		web.restart()
		if err := e.fetch(x, id, "/"); err != nil {
			t.Fatalf("the first guest, the pinned program back: %v", err)
		}
		err := e.fetch(y, id, "/")
		if removed {
			if !resource.IsAppChanged(err) {
				t.Fatalf("precondition: with one limit per app, the second guest: %v", err)
			}
			continue
		}
		if err != nil {
			t.Fatalf("availability: the second held guest, kept paused by the first's requests: %v", err)
		}
	}
}

// Presence on an app: one attached_by entry, mode use, per
// connection with a stream admitted, the owner's included, until its
// lease ends; each change bumps inventory_seq.
func TestAppPresence(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newPortApp(t)
	id := e.createApp(web.port)
	e.fakePrograms(progA)
	if o := e.grantApp(shrA, id, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("share.grant: %+v %v", o, o.Error)
	}
	seq0 := e.seq()
	gl := e.guestLease(guest, shrA, app(id), protocol.ActAppOpen)
	ol := e.lease(app(id), protocol.ActAppOpen)
	for i := 0; i < 3; i++ {
		if err := e.fetch(gl, id, "/"); err != nil {
			t.Fatal(err)
		}
	}
	if err := e.fetch(ol, id, "/"); err != nil {
		t.Fatal(err)
	}
	snap, _ := e.m.Snapshot()
	if len(snap.AttachedBy) != 2 || snap.AttachedBy[0] != (wire.Attachment{Resource: id, Sub: guest.Subject, Mode: wire.ModeUse}) ||
		snap.AttachedBy[1] != (wire.Attachment{Resource: id, Sub: owner.Subject, Mode: wire.ModeUse}) || snap.Seq <= seq0 {
		t.Fatalf("attached_by %+v, seq %d -> %d", snap.AttachedBy, seq0, snap.Seq)
	}
	seq1 := snap.Seq
	gl.end()
	if !tmuxtest.Eventually(5*time.Second, func() bool { snap, _ = e.m.Snapshot(); return len(snap.AttachedBy) == 1 && snap.Seq > seq1 }) {
		t.Fatalf("after the guest's lease ended: %+v", snap.AttachedBy)
	}
	if snap.AttachedBy[0].Sub != owner.Subject || snap.Seq <= seq1 {
		t.Fatalf("attached_by %+v, seq %d -> %d", snap.AttachedBy, seq1, snap.Seq)
	}
	if o := e.op(randomID(), resource.OpAppDelete, app(id), `{}`); o.State != resource.OpSucceeded {
		t.Fatalf("delete: %+v", o)
	}
	if snap, _ = e.m.Snapshot(); len(snap.AttachedBy) != 0 {
		t.Fatalf("a deleted app's presence: %+v", snap.AttachedBy)
	}
}

// An app
// guest's stream needs a share, read again here, that admits this user,
// this target and this action (guestAdmitted); and the lease's own scope
// must name the target (inScope), whatever the share admits. Each refusal
// has a positive of the same shape beside it.
func TestAppGuestStreamNeedsItsShare(t *testing.T) {
	parallel(t)
	const shrC = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SC"
	e := newEnv(t)
	x, y := e.createApp(newPortApp(t).port), e.createApp(newPortApp(t).port)
	tid := e.createTerminal("t")
	e.fakePrograms(progA)
	view := func(l *fakeLease, id string) error {
		s, err := e.m.openTerminal(context.Background(), l, trm(id), provider.AttachView, 80, 24)
		if err == nil {
			_ = s.Close()
		}
		return err
	}
	if o := e.grantApp(shrA, x, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("share.grant X: %+v %v", o, o.Error)
	}
	if o := e.grantShare(shrC, tid, guest.Subject, protocol.RoleTerminalViewer, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("share.grant the terminal: %+v %v", o, o.Error)
	}
	if err := e.fetch(e.guestLease(guest, shrA, app(x), protocol.ActAppOpen), x, "/"); err != nil {
		t.Fatalf("precondition: X, under its share: %v", err)
	}
	if err := view(e.guestLease(guest, shrC, trm(tid), protocol.ActTerminalView), tid); err != nil {
		t.Fatalf("precondition: the terminal, under its share: %v", err)
	}

	// guestAdmitted: the lease's scope names the target, so inScope passes;
	// the share named by Via does not admit it.
	if err := e.fetch(e.guestLease(guest, shrA, app(y), protocol.ActAppOpen), y, "/"); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("another app, under X's share: %v", err)
	}
	if err := view(e.guestLease(guest, shrA, trm(tid), protocol.ActTerminalView), tid); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("a terminal, under an app share: %v", err)
	}
	if err := e.fetch(e.guestLease(guest, shrC, app(x), protocol.ActAppOpen), x, "/"); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("an app, under a terminal share: %v", err)
	}

	// inScope: share B admits Y, so guestAdmitted passes for Y; the lease
	// is scoped to X.
	if o := e.grantApp(shrB, y, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("share.grant Y: %+v %v", o, o.Error)
	}
	if err := e.fetch(e.guestLease(guest, shrB, app(y), protocol.ActAppOpen), y, "/"); err != nil {
		t.Fatalf("precondition: Y, under its share, its lease scoped to Y: %v", err)
	}
	if err := e.fetch(e.guestLease(guest, shrB, app(x), protocol.ActAppOpen), y, "/"); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("a target outside the lease's scope: %v", err)
	}
}
