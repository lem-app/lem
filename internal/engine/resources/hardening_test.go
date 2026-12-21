// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type webApp struct {
	port    int
	mu      sync.Mutex
	origins []string // Origin of every request that reached it
}

func newWebApp(t *testing.T) *webApp {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	a := &webApp{port: ln.Addr().(*net.TCPAddr).Port}
	up := websocket.Upgrader{} // gorilla's default same-origin CheckOrigin
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a.mu.Lock()
		a.origins = append(a.origins, r.Header.Get("Origin"))
		a.mu.Unlock()
		if websocket.IsWebSocketUpgrade(r) {
			c, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			for {
				if _, _, err := c.ReadMessage(); err != nil {
					return
				}
			}
		}
		_, _ = w.Write([]byte("ok"))
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return a
}

func (a *webApp) hits() int { a.mu.Lock(); defer a.mu.Unlock(); return len(a.origins) }

func (e *env) createApp(port int) string {
	e.t.Helper()
	o := e.op(randomID(), resource.OpAppCreate, machine, fmt.Sprintf(`{"label":"web %s","port":%d}`, randomID()[:8], port))
	if o.State != resource.OpSucceeded {
		e.t.Fatalf("app.create: %+v %v", o, o.Error)
	}
	return o.Target.ID
}

func TestDeleteRacesStreamOpen(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newWebApp(t)
	for cycle := 0; cycle < 40; cycle++ {
		id := e.createApp(web.port)
		var wg sync.WaitGroup
		var mu sync.Mutex
		var opened []*loopback.Upstream
		stop := make(chan struct{})
		for g := 0; g < 6; g++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-stop:
						return
					default:
					}
					if u, err := e.m.openApp(context.Background(), e.lease(app(id), protocol.ActAppOpen), app(id), netip.Addr{}); err == nil {
						mu.Lock()
						opened = append(opened, u)
						mu.Unlock()
					}
				}
			}()
		}
		time.Sleep(2 * time.Millisecond)
		if d := e.op(randomID(), resource.OpAppDelete, app(id), `{}`); d.State != resource.OpSucceeded {
			t.Fatalf("delete: %+v", d)
		}
		close(stop)
		wg.Wait()
		for _, u := range opened {
			select {
			case <-u.Done():
			default:
				t.Fatalf("cycle %d: a stream survived app.delete", cycle)
			}
		}
		leaked := e.m.hasTransport(id)
		e.m.strMu.Lock()
		live := len(e.m.streams[id])
		e.m.strMu.Unlock()
		if leaked || live != 0 {
			t.Fatalf("cycle %d: transport leaked=%v, %d streams registered", cycle, leaked, live)
		}
	}
}

func TestAdmittedBeforeDeleteRegisteredAfter(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newWebApp(t)
	id := e.createApp(web.port)
	admitted, release := make(chan struct{}), make(chan struct{})
	e.m.hooks.afterAdmitApp = func() { close(admitted); <-release }
	res := make(chan error, 1)
	go func() {
		u, err := e.m.openApp(context.Background(), e.lease(app(id), protocol.ActAppOpen), app(id), netip.Addr{})
		if u != nil {
			_ = u.Close()
		}
		res <- err
	}()
	<-admitted
	e.m.hooks.afterAdmitApp = nil
	if d := e.op(randomID(), resource.OpAppDelete, app(id), `{}`); d.State != resource.OpSucceeded {
		t.Fatalf("delete: %+v", d)
	}
	close(release)
	if err := <-res; resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("stream registered after delete: %v", err)
	}
	if e.m.hasTransport(id) {
		t.Fatal("transport re-created for a deleted app")
	}
}

func TestResendAfterSuccess(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	web := newWebApp(t)
	tid, aid := e.createTerminal("t"), e.createApp(web.port)
	for _, c := range []struct {
		kind resource.OpKind
		ref  resource.Ref
	}{{resource.OpTerminalStop, trm(tid)}, {resource.OpAppDelete, app(aid)}} {
		first := e.op("K-"+string(c.kind), c.kind, c.ref, `{}`)
		again := e.op("K-"+string(c.kind), c.kind, c.ref, `{}`)
		if first.State != resource.OpSucceeded || again.OpID != first.OpID || again.State != resource.OpSucceeded {
			t.Fatalf("%s resend: %+v then %+v", c.kind, first, again)
		}
		if o := e.op(randomID(), c.kind, c.ref, `{}`); o.Error == nil || o.Error.Code != resource.ErrNotFound {
			t.Fatalf("%s with a new key on a gone resource: %+v", c.kind, o)
		}
		if o := e.op("K-"+string(c.kind), c.kind, c.ref, `{ }`); o.Error == nil || o.Error.Code != resource.ErrIdempotencyMismatch {
			t.Fatalf("%s other bytes under the key: %+v", c.kind, o)
		}
	}

	// Through the verifier: a resend is the same document sealed again, and runs nothing twice; a
	// new stop for the stopped terminal is admitted and finds nothing to stop.
	ve := newVerifier(t, e)
	id := e.createTerminal("u")
	req := []byte(fmt.Sprintf(`{"key":"R","kind":"terminal.stop","target":{"kind":"terminal","id":%q},"args":{}}`, id))
	op1, err := ve.verify(t, "R", req)
	if err != nil {
		t.Fatal(err)
	}
	o1 := e.m.ApplyOperation(context.Background(), op1, wire.MaxVersion)
	op2, err := ve.verify(t, "R", req)
	if err != nil {
		t.Fatalf("resend refused by the verifier: %v", err)
	}
	if o2 := e.m.ApplyOperation(context.Background(), op2, wire.MaxVersion); o2.OpID != o1.OpID || o2.State != resource.OpSucceeded {
		t.Fatalf("resend: %+v then %+v", o1, o2)
	}
	other := []byte(strings.Replace(string(req), `"key":"R"`, `"key":"S"`, 1))
	op3, err := ve.verify(t, "S", other)
	if err != nil {
		t.Fatal(err)
	}
	if o := e.m.ApplyOperation(context.Background(), op3, wire.MaxVersion); o.Error == nil || o.Error.Code != resource.ErrNotFound {
		t.Fatalf("a new stop for a stopped terminal: %+v", o)
	}
}

func TestIdempotencyIsPerPrincipal(t *testing.T) {
	parallel(t)
	st := state.Fresh()
	st.Operations = []resource.Operation{{ID: "op_a", Principal: "https://cp.example|u_a", Key: "K"}}
	if findByKey(st, "https://cp.example|u_b", "K") != nil {
		t.Fatal("another principal's key matched")
	}
	if op := findByKey(st, "https://cp.example|u_a", "K"); op == nil || op.ID != "op_a" {
		t.Fatal("own key not found")
	}
}

func TestCloseVsAttach(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	var wg sync.WaitGroup
	stop := make(chan struct{})
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				if s, err := e.m.openTerminal(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), provider.AttachControl, 80, 24); err == nil {
					_ = s.Close()
				}
			}
		}()
	}
	time.Sleep(300 * time.Millisecond)
	e.m.Close()
	close(stop)
	wg.Wait()
	if n := e.m.Attached(id); n != 0 {
		t.Fatalf("%d attachments after Close", n)
	}
}

func TestMaxResources(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.maxRes = 2
	e.restart()
	e.createTerminal("a")
	e.createTerminal("b")
	if o := e.op(randomID(), resource.OpTerminalCreate, machine, `{"label":"c","cols":80,"rows":24}`); o.Error == nil || o.Error.Code != resource.ErrTooLarge {
		t.Fatalf("over the cap: %+v", o)
	}
}

func TestCloseWaitsForReleases(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	// Longer than ShellHandler.Close's 2 s grace plus 1 s after the kill, which is
	// all Close relied on before.
	e.m.hooks.release = func() { time.Sleep(3500 * time.Millisecond) }
	for i := 0; i < 3; i++ {
		e.attach(id)
	}
	eventually(3*time.Second, func() bool { return clients(e, id) == 3 })
	e.m.Close()
	if n := e.m.Attached(id); n != 0 {
		t.Fatalf("Close returned with %d attachments", n)
	}
	before, _ := os.ReadFile(filepath.Join(e.dir, state.FileName))
	time.Sleep(200 * time.Millisecond)
	after, _ := os.ReadFile(filepath.Join(e.dir, state.FileName))
	if !bytes.Equal(before, after) {
		t.Fatal("state written after Close")
	}
	if _, err := os.Stat(filepath.Join(e.dir, "state.json.tmp")); err == nil {
		t.Fatal("a write in flight after Close")
	}
}

// An attach client never reaped (one hung in its exit on macOS) must not keep a
// revoked engine from exiting.
func TestCloseDoesNotWaitForeverForARelease(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	id := e.createTerminal("t")
	never, entered := make(chan struct{}), make(chan time.Time, 1)
	t.Cleanup(func() { close(never) }) // before newEnv's cleanup (LIFO)
	e.m.hooks.release = func() { entered <- time.Now(); <-never }
	e.m.closeWait = 500 * time.Millisecond
	e.attach(id)
	eventually(3*time.Second, func() bool { return clients(e, id) == 1 })
	done := make(chan time.Time, 1)
	go func() { e.m.Close(); done <- time.Now() }()
	var returned time.Time
	select {
	case returned = <-done:
	case <-time.After(8 * time.Second): // ShellHandler.Close's 3 s, then closeWait
		t.Fatal("Close is still waiting for a release that never comes")
	}
	// The release was reached and blocked, and the bound is what let Close
	// return: not before closeWait after the release began.
	select {
	case began := <-entered:
		if d := returned.Sub(began); d < e.m.closeWait-50*time.Millisecond {
			t.Fatalf("Close returned %v after the release began, before the %v bound", d, e.m.closeWait)
		}
	default:
		t.Fatal("the release hook was never entered: the bound was not exercised")
	}
}

func TestEndedTerminalsAndFinishedOperationsKept30Days(t *testing.T) {
	parallel(t)
	now := time.Now().UTC()
	day := 24 * time.Hour
	at := func(d time.Duration) *time.Time { x := now.Add(-d); return &x }
	terminal := func(id string, ended *time.Time) state.Resource {
		return state.Resource{
			Meta:     resource.Meta{Ref: resource.Ref{Kind: resource.KindTerminal, ID: id}},
			Terminal: &state.TerminalRecord{Status: resource.TerminalStatus{State: resource.TermStopped}, EndedAt: ended},
		}
	}
	st := &state.State{
		Resources: []state.Resource{terminal("recent", at(30*day-time.Hour)), terminal("old", at(30*day+time.Hour))},
		Operations: []resource.Operation{
			{ID: "recent", State: resource.OpSucceeded, FinishedAt: at(30*day - time.Hour)},
			{ID: "old", State: resource.OpSucceeded, FinishedAt: at(30*day + time.Hour)},
		},
	}
	prune(st, now)
	if len(st.Resources) != 1 || st.Resources[0].Ref.ID != "recent" {
		t.Fatalf("want only the terminal ended under 30 days ago kept, got %+v", st.Resources)
	}
	if len(st.Operations) != 1 || st.Operations[0].ID != "recent" {
		t.Fatalf("want only the operation finished under 30 days ago kept, got %+v", st.Operations)
	}
}
