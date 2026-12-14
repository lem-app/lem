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
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// harnesses bounds how many of this package's tests run at once, at one
// for every eight CPUs and at least two. Many tests prove that something
// does not happen with a fixed wait (no redial, no ended connection, no
// input reaching the shell); a busy machine stretches when a control
// would act, and a removed control could then act just after the wait.
// At this bound each test has CPUs to spare, as on a 4-core runner.
var harnesses = make(chan struct{}, max(2, runtime.NumCPU()/8))

// parallel is t.Parallel within the bound of harnesses.
func parallel(t *testing.T) {
	t.Helper()
	t.Parallel()
	harnesses <- struct{}{}
	t.Cleanup(func() { <-harnesses })
}

const machineID = "m_test"

var owner = protocol.Principal{Issuer: "https://cp.example", Subject: "u_owner", Tenant: "t_1"}

// env is one engine: a real tmux server on a private socket, a state
// directory, and a Manager over them. restart builds a new Manager (and
// Store) over the same directory and server, as an engine restart does.
type env struct {
	t       *testing.T
	srv     *tmuxtest.Server
	dir     string
	runner  tmux.Runner
	boot    string
	sysd    func() error
	cpMu    sync.Mutex // guards cpAt: the manager reads it from its own goroutines
	cpAt    time.Time  // control-plane time: now and setNow
	m       *Manager
	opened  state.Opened
	key     bool // key material present
	origins Origins
	maxRes  int
	selfPID int // app.discover's own process: 0 is the test process
	// discover: app.discover's scan (nil: loopback.Discover)
	discover func(context.Context, loopback.DiscoverRequest) ([]loopback.Discovered, bool, error)
	// copyWindow: the copy watch's window after an input (0: the
	// default), for a start or restart after it is set.
	copyWindow time.Duration
	mu         sync.Mutex
	// belowV4: the control session did not negotiate sharing apps
	// (Config.AppSharing false).
	belowV4 atomic.Bool
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{t: t, srv: tmuxtest.Start(t), boot: "boot-a", cpAt: time.Unix(1_800_000_000, 0), key: true, origins: Origins{Suffix: "u.lem.test"},
		sysd: func() error { return nil }}
	e.dir = filepath.Join(t.TempDir(), "state")
	if err := state.CheckDir(e.dir, os.Geteuid()); err != nil {
		t.Fatal(err)
	}
	e.runner = &tmux.ExecRunner{Bin: e.srv.Bin, Sock: e.srv.Sock, Env: e.srv.Env()}
	e.start()
	return e
}

// now is the env's control-plane time (Config.CPNow); setNow moves it.
// Both lock: the manager reads it from its own goroutines (a stream's
// close writes state, which prunes by CP time).
func (e *env) now() time.Time { e.cpMu.Lock(); defer e.cpMu.Unlock(); return e.cpAt }

func (e *env) setNow(t time.Time) { e.cpMu.Lock(); defer e.cpMu.Unlock(); e.cpAt = t }

func (e *env) bootID() (string, error) { e.mu.Lock(); defer e.mu.Unlock(); return e.boot, nil }

func (e *env) provider() *tmux.Provider {
	return tmux.New(tmux.Config{
		Runner: e.runner, Bin: e.srv.Bin, Sock: e.srv.Sock,
		User:       tmux.Account{UID: uint32(os.Getuid()), Home: e.srv.Home, Shell: "/bin/sh"},
		Supervisor: func() error { return e.sysd() }, BootID: e.bootID, Env: e.srv.Env(),
		CopyInputWindow: e.copyWindow, CopyDir: e.srv.CopyDir(),
	})
}

func (e *env) start() {
	e.t.Helper()
	store, opened, err := state.Open(e.dir, e.key, time.Now())
	if err != nil {
		e.t.Fatal(err)
	}
	e.opened = opened
	m, err := New(context.Background(), Config{
		MachineID: machineID, Owner: owner,
		CPNow:      func() (time.Time, bool) { return e.now(), true },
		AppSharing: func() bool { return !e.belowV4.Load() },
		Store:      store, Opened: opened, Journal: state.OpenJournal(e.dir),
		terminals: e.provider(), apps: loopback.Resolver{}, EngineUID: uint32(os.Getuid()), Origins: e.origins, maxResources: e.maxRes, selfPID: e.selfPID, discover: e.discover,
		Debounce: 10 * time.Millisecond, ReconcileInterval: time.Hour,
	})
	if err != nil {
		e.t.Fatal(err)
	}
	if e.m != nil {
		e.m.Close()
	}
	e.m = m
	e.t.Cleanup(m.Close)
}

func (e *env) restart() { e.start() }

func randomID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

func (e *env) grant(res resource.Ref, act protocol.Action) protocol.Grant {
	return protocol.Grant{PermitID: randomID(), Principal: owner, Machine: machineID,
		Scopes: []protocol.Scope{{Resource: res, Actions: []protocol.Action{act}}}, NotAfter: e.now().Add(time.Minute)}
}

var machine = resource.Ref{Kind: resource.KindMachine, ID: machineID}

func trm(id string) resource.Ref { return resource.Ref{Kind: resource.KindTerminal, ID: id} }
func app(id string) resource.Ref { return resource.Ref{Kind: resource.KindApp, ID: id} }

// doc is one operation request: its exact bytes and the document as
// ForOperationRequest would return it.
func doc(t *testing.T, key string, kind resource.OpKind, target resource.Ref, args string) ([]byte, protocol.OperationRequest) {
	t.Helper()
	raw := fmt.Sprintf(`{"key":%q,"kind":%q,"target":{"kind":%q,"id":%q},"args":%s}`, key, kind, target.Kind, target.ID, args)
	var d struct {
		Key    string          `json:"key"`
		Kind   string          `json:"kind"`
		Target resource.Ref    `json:"target"`
		Args   json.RawMessage `json:"args"`
	}
	if err := json.Unmarshal([]byte(raw), &d); err != nil {
		t.Fatal(err)
	}
	return []byte(raw), protocol.OperationRequest{Key: d.Key, Kind: protocol.Action(d.Kind), Target: d.Target, Args: d.Args}
}

func (e *env) apply(g protocol.Grant, key string, kind resource.OpKind, target resource.Ref, args string) Outcome {
	e.t.Helper()
	raw, req := doc(e.t, key, kind, target, args)
	return e.m.applyOperation(context.Background(), g, raw, req, wire.MaxVersion, nil)
}

func (e *env) op(key string, kind resource.OpKind, target resource.Ref, args string) Outcome {
	e.t.Helper()
	return e.apply(e.grant(target, kind.Action()), key, kind, target, args)
}

func (e *env) createTerminal(label string) string {
	e.t.Helper()
	o := e.op(randomID(), resource.OpTerminalCreate, machine, fmt.Sprintf(`{"label":%q,"cols":80,"rows":24}`, label))
	if o.State != resource.OpSucceeded {
		e.t.Fatalf("terminal.create: %+v %v", o, o.Error)
	}
	return o.Target.ID
}

func (e *env) row(id string) *state.Resource {
	st := e.m.cfg.Store.Snapshot()
	if i := st.Find(id); i >= 0 {
		return &st.Resources[i]
	}
	return nil
}

// lease is a test Lease.
type fakeLease struct {
	g    protocol.Grant
	mu   sync.Mutex
	live bool
	done chan struct{}
	once sync.Once
}

func (e *env) lease(res resource.Ref, act protocol.Action) *fakeLease {
	return &fakeLease{g: e.grant(res, act), live: true, done: make(chan struct{})}
}

func (l *fakeLease) Grant() (protocol.Grant, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.g, l.live
}
func (l *fakeLease) Done() <-chan struct{} { return l.done }
func (l *fakeLease) end() {
	l.mu.Lock()
	l.live = false
	l.mu.Unlock()
	l.once.Do(func() { close(l.done) })
}

func (e *env) attach(id string) (*attach.Stream, *fakeLease) {
	e.t.Helper()
	l := e.lease(trm(id), protocol.ActTerminalAttach)
	s, err := e.m.openTerminal(context.Background(), l, trm(id), provider.AttachControl, 80, 24)
	if err != nil {
		e.t.Fatalf("attach %s: %v", id, err)
	}
	return s, l
}

// collector reads a stream into a buffer in the background.
type collector struct {
	mu  sync.Mutex
	buf bytes.Buffer
	eof chan struct{}
}

func collect(r io.Reader) *collector {
	c := &collector{eof: make(chan struct{})}
	go func() {
		b := make([]byte, 4096)
		for {
			n, err := r.Read(b)
			c.mu.Lock()
			c.buf.Write(b[:n])
			c.mu.Unlock()
			if err != nil {
				close(c.eof)
				return
			}
		}
	}()
	return c
}

func (c *collector) has(s string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return strings.Contains(c.buf.String(), s)
}
