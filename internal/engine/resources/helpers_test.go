// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/holdertest"
	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/screen"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Many tests prove something does not happen with a fixed wait; on a busy
// machine a removed control could act just after it. One harness per eight CPUs
// (at least two) leaves each test CPUs to spare, as on a 4-core runner. The
// CPUs are the ones this process may use, not the machine's: a run held to a
// share of a large machine would otherwise start a harness for every eight
// cores it cannot use.
var harnesses = make(chan struct{}, max(2, runtime.GOMAXPROCS(0)/8))

func parallel(t *testing.T) {
	t.Helper()
	t.Parallel()
	harnesses <- struct{}{}
	t.Cleanup(func() { <-harnesses })
}

const machineID = "m_test"

var owner = protocol.Principal{Issuer: "https://cp.example", Subject: "u_owner", Tenant: "t_1"}

// One machine's labels key for every test: a test that opens a name or seals arguments uses it.
var testLabelsKey = []byte("lem test labels key, 32 bytes..!")

type env struct {
	t    *testing.T
	hold *testHolder
	dir  string
	boot string
	// What the manager is given as its terminals; nil is the holder's own provider.
	terminals func() provider.TerminalProvider
	cpMu      sync.Mutex // guards cpAt: the manager reads it from its own goroutines
	cpAt      time.Time
	m         *Manager
	opened    state.Opened
	key       bool // key material present
	origins   Origins
	maxRes    int
	selfPID   int // app.discover's own process: 0 is the test process
	// nil: loopback.Discover
	discover func(context.Context, loopback.DiscoverRequest) ([]loopback.Discovered, bool, error)
	// What the manager is given in place of the test's holder itself.
	holder Holder
	// machine.update's: the running version and the start; nil start refuses every update.
	engineVersion func() string
	update        func(ctx context.Context, version string) error
	// Terminals a test made by number.
	made int

	mu sync.Mutex
	// The control session did not negotiate sharing apps.
	belowV4 atomic.Bool
}

func newEnv(t *testing.T) *env {
	t.Helper()
	return newEnvLimits(t, ptyholder.Limits{})
}

// newEnvLimits is newEnv with a holder that keeps those bounds.
func newEnvLimits(t *testing.T, lim ptyholder.Limits) *env {
	t.Helper()
	e := &env{t: t, boot: "boot-a", cpAt: time.Unix(1_800_000_000, 0), key: true, origins: Origins{Suffix: "u.lem.test"}}
	e.hold = startTestHolder(t, e.bootID, lim)
	e.dir = filepath.Join(t.TempDir(), "state")
	if err := state.CheckDir(e.dir, os.Geteuid()); err != nil {
		t.Fatal(err)
	}
	e.start()
	return e
}

// testHolder is a holder with the emulator it ships with, in this process: a manager made
// anew finds it as an engine that restarted finds its holder. Each run of it is told apart by
// its start, as two runs of a real one are by that and their process IDs.
type testHolder struct {
	t    *testing.T
	root string
	home string
	sock string
	c    *ptyholder.Client
	boot func() (string, error)
	lim  ptyholder.Limits

	// One start or stop at a time. A supervisor asks for the next holder as soon as this one
	// answers nobody, which is before its shells have ended and it has let go of the lock: the
	// next would find the lock taken and end, and nothing here would start another.
	turn   sync.Mutex
	mu     sync.Mutex
	cancel context.CancelFunc
	served chan error
	done   func()
	began  int64
	onRun  func(ptyholder.Info)
}

func startTestHolder(t *testing.T, boot func() (string, error), lim ptyholder.Limits) *testHolder {
	t.Helper()
	// Short: a socket's path is limited to about a hundred bytes.
	root, err := os.MkdirTemp("", "lh")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	h := &testHolder{t: t, root: root, home: filepath.Join(root, "home"), sock: filepath.Join(root, "run", "holder.sock"), boot: boot, lim: lim}
	if err := os.Mkdir(h.home, 0o700); err != nil {
		t.Fatal(err)
	}
	h.c = &ptyholder.Client{Socket: h.sock}
	h.start()
	t.Cleanup(h.stop)
	return h
}

func (h *testHolder) start() {
	h.t.Helper()
	h.turn.Lock()
	defer h.turn.Unlock()
	// A run is known by the second it began in: the next one begins in a later second.
	for time.Now().Unix() <= h.began {
		time.Sleep(20 * time.Millisecond)
	}
	holdertest.Warm()
	ctx, cancel := context.WithCancel(context.Background())
	newScreen, done := ptyholder.Emulator(screen.Limits{})
	served := make(chan error, 1)
	go func() {
		served <- ptyholder.Serve(ctx, ptyholder.Config{Socket: h.sock, NewScreen: newScreen, Limits: h.lim, Logf: log.Printf,
			Env:  []string{"PATH=" + os.Getenv("PATH"), "PS1=$ ", "ENV="},
			User: hostuser.Account{UID: uint32(os.Getuid()), Home: h.home, Shell: "/bin/sh"}})
	}()
	h.mu.Lock()
	h.cancel, h.served, h.done = cancel, served, done
	h.mu.Unlock()
	var info ptyholder.Info
	if !eventually(10*time.Second, func() bool {
		var err error
		info, err = h.c.Hello(context.Background())
		return err == nil
	}) {
		h.t.Fatal("the holder never answered")
	}
	h.mu.Lock()
	h.began = info.Start
	f := h.onRun
	h.mu.Unlock()
	if f != nil {
		f(info)
	}
}

// stop ends the holder, and with it every shell it holds.
func (h *testHolder) stop() {
	h.turn.Lock()
	defer h.turn.Unlock()
	h.mu.Lock()
	cancel, served, done := h.cancel, h.served, h.done
	h.cancel = nil
	h.mu.Unlock()
	if cancel == nil {
		return
	}
	cancel()
	select {
	case <-served:
	case <-time.After(15 * time.Second):
		h.t.Error("the holder did not stop")
	}
	done()
}

func (h *testHolder) Provider() *ptyholder.Provider {
	return &ptyholder.Provider{Client: h.c, BootID: h.boot}
}

func (h *testHolder) OnRun(f func(ptyholder.Info)) {
	h.mu.Lock()
	h.onRun = f
	h.mu.Unlock()
}

func (h *testHolder) info(id string) ptyholder.TermInfo {
	h.t.Helper()
	_, ti, err := h.c.Status(context.Background(), id)
	if err != nil {
		h.t.Fatalf("status of %s: %v", id, err)
	}
	return ti
}

// terminals is every terminal the holder has.
func (h *testHolder) terminals() []string {
	h.t.Helper()
	_, list, err := h.c.List(context.Background())
	if err != nil {
		h.t.Fatal(err)
	}
	var ids []string
	for _, ti := range list {
		ids = append(ids, ti.ID)
	}
	return ids
}

// shown is the terminal as a new viewer is shown it: the text of a snapshot.
func (h *testHolder) shown(id string) string {
	h.t.Helper()
	v, err := h.c.View(context.Background(), id)
	if err != nil {
		h.t.Fatal(err)
	}
	defer v.Close()
	_ = v.SetReadDeadline(time.Now().Add(10 * time.Second))
	ev, err := v.Next()
	if err != nil || ev.Kind != ptyholder.EventSnapshot {
		h.t.Fatalf("snapshot of %s: %+v, %v", id, ev.Kind, err)
	}
	return string(ev.Data)
}

func eventually(d time.Duration, ok func() bool) bool {
	deadline := time.Now().Add(d)
	for {
		if ok() {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// Both lock: the manager reads it from its own goroutines (a stream's close
// writes state, which prunes by CP time).
func (e *env) now() time.Time { e.cpMu.Lock(); defer e.cpMu.Unlock(); return e.cpAt }

func (e *env) setNow(t time.Time) { e.cpMu.Lock(); defer e.cpMu.Unlock(); e.cpAt = t }

func (e *env) bootID() (string, error) { e.mu.Lock(); defer e.mu.Unlock(); return e.boot, nil }

func (e *env) start() {
	e.t.Helper()
	store, opened, err := state.Open(e.dir, e.key, time.Now())
	if err != nil {
		e.t.Fatal(err)
	}
	e.opened = opened
	m, err := New(context.Background(), Config{
		MachineID: machineID, Owner: owner, LabelsKey: testLabelsKey,
		CPNow:      func() (time.Time, bool) { return e.now(), true },
		AppSharing: func() bool { return !e.belowV4.Load() },
		Store:      store, Opened: opened, Journal: state.OpenJournal(e.dir),
		Holder: e.holderOf(), terminals: e.terminalProvider(), apps: loopback.Resolver{}, EngineUID: uint32(os.Getuid()), Origins: e.origins, maxResources: e.maxRes, selfPID: e.selfPID, discover: e.discover,
		Debounce: 10 * time.Millisecond, ReconcileInterval: time.Hour,
		EngineVersion: e.engineVersion, Update: e.update,
	})
	if err != nil {
		e.t.Fatal(err)
	}
	if e.m != nil {
		e.m.Close()
	}
	e.m = m
	// The tests of what a frame is told do not wait out the time a frame shows a notice for.
	m.hooks.noticeEvery = 20 * time.Millisecond
	e.t.Cleanup(m.Close)
}

func (e *env) holderOf() Holder {
	if e.holder != nil {
		return e.holder
	}
	return e.hold
}

func (e *env) restart() { e.start() }

func (e *env) terminalProvider() provider.TerminalProvider {
	if e.terminals != nil {
		return e.terminals()
	}
	return nil
}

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

// As a page sends it to an engine at the newest version: a label and cwd go sealed under the
// machine's labels key, byte for byte as written, so the engine's own checks still see them.
func doc(t *testing.T, key string, kind resource.OpKind, target resource.Ref, args string) ([]byte, protocol.OperationRequest) {
	t.Helper()
	return plainDoc(t, key, kind, target, sealTestArgs(t, key, kind, target, args))
}

// A page resends an operation byte for byte, so the same arguments seal once per test binary:
// a resend must hash the same.
var sealedTestArgs sync.Map

func sealTestArgs(t *testing.T, key string, kind resource.OpKind, target resource.Ref, args string) string {
	t.Helper()
	ck := strings.Join([]string{key, string(kind), target.ID, args}, "\x00")
	if v, ok := sealedTestArgs.Load(ck); ok {
		return v.(string)
	}
	out := sealTestArgsOnce(t, key, kind, target, args)
	sealedTestArgs.Store(ck, out)
	return out
}

func sealTestArgsOnce(t *testing.T, key string, kind resource.OpKind, target resource.Ref, args string) string {
	t.Helper()
	switch kind {
	case resource.OpTerminalCreate, resource.OpAppCreate, resource.OpTerminalRename, resource.OpAppRename:
	default:
		return args
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal([]byte(args), &m); err != nil {
		return args // a malformed document stays malformed
	}
	label, ok := m["label"]
	if !ok {
		return args
	}
	pt := `{"label":` + string(label)
	if cwd, ok := m["cwd"]; ok {
		pt += `,"cwd":` + string(cwd)
	}
	pt += "}"
	sealed, err := protocol.SealArgs(testLabelsKey, string(kind), target.ID, key, []byte(pt))
	if err != nil {
		t.Fatal(err)
	}
	delete(m, "label")
	delete(m, "cwd")
	m["sealed"], _ = json.Marshal(sealed)
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// As written: what an engine below 8 takes, or a document a test means to be refused.
func plainDoc(t *testing.T, key string, kind resource.OpKind, target resource.Ref, args string) ([]byte, protocol.OperationRequest) {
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

func (e *env) attach(id string) (*TermStream, *fakeLease) {
	e.t.Helper()
	l := e.lease(trm(id), protocol.ActTerminalAttach)
	s, err := e.m.openTerminal(context.Background(), l, trm(id), provider.AttachControl, 80, 24)
	if err != nil {
		e.t.Fatalf("attach %s: %v", id, err)
	}
	return s, l
}

// collector reads an attachment as a frame does: it keeps the text a terminal would be
// written (a snapshot's and the output after it) and every DAT as it came.
type collector struct {
	mu    sync.Mutex
	buf   bytes.Buffer
	dats  [][]byte
	snaps int
	eof   chan struct{}
}

func collect(s *TermStream) *collector {
	c := &collector{eof: make(chan struct{})}
	go func() {
		defer close(c.eof)
		for {
			p, err := s.NextDAT()
			if err != nil {
				return
			}
			c.mu.Lock()
			c.dats = append(c.dats, p)
			switch {
			case p[0] == tagStdout:
				c.buf.Write(p[1:])
			case p[0] == wire.TagSnapshot && p[1] == wire.SnapshotChunk:
				c.buf.Write(p[wire.SnapshotHead:])
			case p[0] == wire.TagSnapshot && p[1] == wire.SnapshotBegin:
				c.snaps++
			}
			c.mu.Unlock()
		}
	}()
	return c
}

func (c *collector) has(s string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return strings.Contains(c.buf.String(), s)
}

func (c *collector) text() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buf.String()
}

// tagged is every DAT that came with that tag.
func (c *collector) tagged(tag byte) [][]byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out [][]byte
	for _, p := range c.dats {
		if p[0] == tag {
			out = append(out, p)
		}
	}
	return out
}
