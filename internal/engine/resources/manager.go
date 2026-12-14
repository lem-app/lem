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
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os/exec"
	"reflect"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type TerminalStream = attach.Stream

type AppUpstream = loopback.Upstream

var Units = tmux.Units

type Config struct {
	MachineID string
	Owner     protocol.Principal
	// Operation grants expire in CP time.
	CPNow func() (time.Time, bool)
	// Without it no guest is admitted to an app. Unset: never.
	AppSharing func() bool

	Store   *state.Store
	Opened  state.Opened
	Journal *state.Journal

	EngineUID uint32
	TmuxBin   string
	TmuxSock  string
	ProcRoot  string

	Origins Origins

	ReconcileInterval time.Duration
	Debounce          time.Duration
	MaxAttachments    int
	Now               func() time.Time

	terminals    provider.TerminalProvider
	apps         provider.UpstreamResolver
	maxResources int
	selfPID      int
	discover     func(context.Context, loopback.DiscoverRequest) ([]loopback.Discovered, bool, error)
}

type Manager struct {
	cfg       Config
	terminals provider.TerminalProvider
	apps      provider.UpstreamResolver

	// Idempotency lookup, busy check and first persist happen under opMu; never held while
	// waiting on a provider.
	opMu       sync.Mutex
	active     map[string]string
	creating   map[string]string
	appsReady  bool
	termsReady bool
	adopt      bool

	attMu    sync.Mutex
	attached map[string]int
	attWG    sync.WaitGroup

	// Close waits for these, so nothing is written after it.
	bgWG sync.WaitGroup

	strMu     sync.Mutex
	streams   map[string]map[*liveStream]struct{}
	trans     map[transKey]*http.Transport
	gone      map[string]bool
	closed    bool
	closeWait time.Duration

	cpMu     sync.Mutex
	copies   map[string]*copyWatch
	typists  map[string]int
	resuming map[string]*time.Timer
	cpClosed bool
	cpWG     sync.WaitGroup

	jMu       sync.Mutex
	seenOpens map[string]bool

	notifyMu sync.Mutex
	timer    *time.Timer
	changes  chan struct{}

	reconcileMu sync.Mutex
	kick        chan struct{}

	origMu  sync.Mutex
	origins Origins

	shMu          sync.Mutex
	sharesChanged func()

	who    map[string]map[uint64]presence
	whoSeq uint64

	viewMu     sync.Mutex
	views      map[*attach.Stream]struct{}
	viewGuard  bool
	viewTerms  map[string]map[*attach.Stream]struct{}
	viewDone   bool
	viewWG     sync.WaitGroup
	viewCtx    context.Context
	viewCancel context.CancelFunc

	// Taken after attMu when both are held.
	noteMu sync.Mutex
	notes  map[string]*noteQueue

	// appWho under attMu; held and checked under pinMu; progs under resolveMu, which also orders resolves.
	appWho    map[string]map[lease]appUse
	pinMu     sync.Mutex
	held      map[string]string
	checked   map[checkKey]time.Time
	resolveMu sync.Mutex
	progs     map[string][]progEntry

	hooks hooks
}

type hooks struct {
	beforeNewSession func() error
	afterNewSession  func() error
	running          func(resource.OpKind)
	afterAdmitApp    func()
	release          func()
	copied           func(id string)
	noViewStream     bool
	viewAtSYNSize    bool
	noViewGuard      bool
	noViewFollow     bool
	holdNotes        bool

	resolveProgram func(t loopback.Tables, root string, uid uint32, rows []loopback.Socket) ([32]byte, error)
	onePool        bool
	noProgramPin   bool
	noRevokeClose  bool
	everyCheck     bool
	appRateKey     bool
	onTables       func()
}

// Well past the 3 s ShellHandler.Close takes at most to kill an attach client.
const closeWait = 10 * time.Second

var errKilled = errors.New("resources: killed (test hook)")

var errClosed = resource.Errorf(resource.ErrUnavailable, "engine is shutting down", "")

type liveStream struct {
	close    func()
	via, sub string
}

// Per principal: an app that authenticates the TCP connection (NTLM, Negotiate) must never
// serve a guest on the owner's connection.
type transKey struct{ app, sub, via string }

// With tmux unreachable, terminal operations are refused until Run's reconciler completes the pass.
func New(ctx context.Context, cfg Config) (*Manager, error) {
	if cfg.Store == nil || cfg.CPNow == nil || cfg.MachineID == "" {
		return nil, fmt.Errorf("resources: Store, CPNow and MachineID are required")
	}
	cfg.Store.SetCPClock(cfg.CPNow)
	if err := cfg.Origins.validate(); err != nil {
		return nil, err
	}
	if cfg.ReconcileInterval == 0 {
		cfg.ReconcileInterval = 30 * time.Second
	}
	if cfg.Debounce == 0 {
		cfg.Debounce = time.Second
	}
	if cfg.MaxAttachments == 0 {
		cfg.MaxAttachments = 8
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.ProcRoot == "" {
		cfg.ProcRoot = "/proc"
	}
	if cfg.maxResources == 0 {
		cfg.maxResources = resource.MaxResources
	}
	viewCtx, viewCancel := context.WithCancel(context.Background())
	m := &Manager{
		cfg:        cfg,
		terminals:  cfg.terminals,
		apps:       cfg.apps,
		active:     map[string]string{},
		creating:   map[string]string{},
		attached:   map[string]int{},
		who:        map[string]map[uint64]presence{},
		views:      map[*attach.Stream]struct{}{},
		viewTerms:  map[string]map[*attach.Stream]struct{}{},
		viewCtx:    viewCtx,
		viewCancel: viewCancel,
		notes:      map[string]*noteQueue{},
		streams:    map[string]map[*liveStream]struct{}{},
		trans:      map[transKey]*http.Transport{},
		appWho:     map[string]map[lease]appUse{},
		held:       map[string]string{},
		checked:    map[checkKey]time.Time{},
		progs:      map[string][]progEntry{},
		gone:       map[string]bool{},
		seenOpens:  map[string]bool{},
		copies:     map[string]*copyWatch{},
		typists:    map[string]int{},
		resuming:   map[string]*time.Timer{},
		changes:    make(chan struct{}, 1),
		kick:       make(chan struct{}, 1),
		adopt:      cfg.Opened.Lost,
		origins:    cfg.Origins,
		closeWait:  closeWait,
	}
	if m.apps == nil {
		m.apps = loopback.Resolver{ProcRoot: cfg.ProcRoot}
	}
	if m.terminals == nil {
		p, err := newTmux(ctx, cfg)
		if err != nil {
			return nil, err
		}
		m.terminals = p
	}
	for _, q := range cfg.Opened.Quarantined {
		m.journal(state.Entry{Event: "state", Outcome: "quarantined", Detail: q.Error()})
	}
	if cfg.Opened.CorruptPath != "" {
		m.journal(state.Entry{Event: "state", Outcome: "corrupt", Detail: cfg.Opened.CorruptPath})
	}
	m.Reconcile(ctx)
	return m, nil
}

func newTmux(ctx context.Context, cfg Config) (*tmux.Provider, error) {
	acct, err := tmux.LookupAccount(ctx, cfg.EngineUID)
	if err != nil {
		return nil, fmt.Errorf("resources: %w", err)
	}
	bin := cfg.TmuxBin
	if bin == "" {
		if bin, err = exec.LookPath("tmux"); err != nil {
			bin = "tmux"
		}
	}
	sock := cfg.TmuxSock
	if sock == "" {
		sock = tmux.DefaultSocket()
	}
	return tmux.New(tmux.Config{Runner: &tmux.ExecRunner{Bin: bin, Sock: sock}, Bin: bin, Sock: sock, User: acct}), nil
}

func (m *Manager) Run(ctx context.Context) {
	t := time.NewTicker(m.cfg.ReconcileInterval)
	defer t.Stop()
	lastPrune := time.Time{}
	for {
		if m.cfg.Journal != nil && m.cfg.Now().Sub(lastPrune) > 24*time.Hour {
			lastPrune = m.cfg.Now()
			if err := m.cfg.Journal.Prune(lastPrune, resource.Retention); err != nil {
				log.Printf("resources: journal prune: %v", err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-m.kick:
		}
		m.Reconcile(ctx)
		m.pruneExpiredShares()
		m.recheckHeld()
	}
}

func (m *Manager) pruneExpiredShares() {
	now, ok := m.cfg.CPNow()
	st := m.cfg.Store.Snapshot()
	if !ok || st == nil {
		return
	}
	due := false
	for _, s := range st.Shares {
		due = due || !s.NotAfter.After(now)
	}
	for _, t := range st.ShareTombstones {
		due = due || !t.NotAfter.After(now)
	}
	if !due {
		return
	}
	if err := m.cfg.Store.Update(func(*state.State) error { return nil }); err != nil {
		log.Printf("resources: prune expired shares: %v", err)
		return
	}
	m.notify()
	m.endRevokedGuests()
}

func (m *Manager) Changes() <-chan struct{} { return m.changes }

func (m *Manager) notify() {
	m.notifyMu.Lock()
	defer m.notifyMu.Unlock()
	if m.timer != nil {
		return
	}
	m.timer = time.AfterFunc(m.cfg.Debounce, func() {
		m.notifyMu.Lock()
		m.timer = nil
		m.notifyMu.Unlock()
		select {
		case m.changes <- struct{}{}:
		default:
		}
	})
}

func (m *Manager) kickReconcile() {
	select {
	case m.kick <- struct{}{}:
	default:
	}
}

func (m *Manager) isClosed() bool {
	m.strMu.Lock()
	defer m.strMu.Unlock()
	return m.closed
}

func (m *Manager) update(fn func(*state.State) error) error {
	if m.isClosed() {
		return errClosed
	}
	changed, sharesChanged := false, false
	err := m.cfg.Store.Update(func(st *state.State) error {
		before, beforeShares := m.items(st), append([]state.Share(nil), st.Shares...)
		if err := fn(st); err != nil {
			return err
		}
		// Store.Update prunes ended resources' shares after fn; do it here too so this write's comparison sees it.
		st.PruneShares()
		sharesChanged = !reflect.DeepEqual(beforeShares, append([]state.Share(nil), st.Shares...))
		if sharesChanged || !reflect.DeepEqual(before, m.items(st)) {
			st.InventorySeq++
			changed = true
		}
		return nil
	})
	if err == nil && changed {
		m.notify()
	}
	if err == nil && sharesChanged {
		m.sharesDidChange()
	}
	return err
}

func (m *Manager) journal(e state.Entry) {
	if m.cfg.Journal == nil || m.isClosed() {
		return
	}
	e.Time = m.cfg.Now().UTC()
	if err := m.cfg.Journal.Append(e); err != nil {
		log.Printf("resources: journal: %v", err)
	}
}

type Hello struct {
	StateID      string
	InventorySeq uint64
	Degraded     string
	Capabilities []wire.Capability
}

// While degraded, the stored state_id (or a stable sentinel) keeps every reconnect on the same lineage.
func (m *Manager) Hello(ctx context.Context) Hello {
	h := Hello{Capabilities: []wire.Capability{
		m.terminals.Capabilities(ctx).Wire(),
		m.apps.Capabilities(ctx).Wire(),
		hostCapabilities().Wire(),
	}}
	st := m.cfg.Store.Snapshot()
	switch {
	case st == nil:
		h.Degraded = state.DegradedNewerSchema
		if h.StateID = m.cfg.Store.StoredStateID(); h.StateID == "" {
			h.StateID = sentinelStateID(m.cfg.MachineID)
		}
	default:
		h.StateID, h.InventorySeq = st.StateID, st.InventorySeq
		if m.cfg.Opened.Lost {
			h.Degraded = state.DegradedStateLost
		}
	}
	return h
}

func sentinelStateID(machineID string) string {
	sum := sha256.Sum256(append([]byte("lem-degraded-state-id-v1\x00"), machineID...))
	return base64.RawURLEncoding.EncodeToString(sum[:16])
}

// Never set on darwin, which is true: macOS has no per-user linger.
func hostCapabilities() provider.Capabilities {
	c := provider.Capabilities{Provider: "host", Available: true, Has: map[provider.Capability]bool{}}
	if lingerEnabled() {
		c.Has["host.linger"] = true
	}
	return c
}

func (m *Manager) HelloAck(epoch uint64) error { return m.cfg.Store.RaiseEpoch(epoch) }

func (m *Manager) PolicyRevoke(epoch uint64, permitIDs []string, cpNow time.Time) error {
	return m.cfg.Store.Revoke(epoch, permitIDs, cpNow)
}

// While degraded nothing is known: any well-formed ID passes and the stream open fails state_unavailable.
func (m *Manager) ResourceExists(ref protocol.Ref) bool {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return resource.ValidRef(ref)
	}
	i := st.Find(ref.ID)
	return i >= 0 && st.Resources[i].Ref.Kind == ref.Kind && active(st.Resources[i])
}

func (m *Manager) ResourceNamed(ref protocol.Ref) bool {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return resource.ValidRef(ref)
	}
	i := st.Find(ref.ID)
	return i >= 0 && st.Resources[i].Ref.Kind == ref.Kind
}

func (m *Manager) OperationReplay(p protocol.Principal, opKey string, reqHash [32]byte, res protocol.Ref) bool {
	st := m.cfg.Store.Snapshot()
	if st == nil || p != m.cfg.Owner {
		return false
	}
	op := findByKey(st, resource.PrincipalString(p), opKey)
	return op != nil && op.State.Finished() && op.RequestHash == resource.Hash(reqHash) && op.Target == res
}

func findByKey(st *state.State, principal, key string) *resource.Operation {
	for i := range st.Operations {
		if st.Operations[i].Principal == principal && st.Operations[i].Key == key {
			return &st.Operations[i]
		}
	}
	return nil
}

func active(r state.Resource) bool {
	if r.Terminal != nil {
		return !r.Terminal.Status.State.Ended()
	}
	return r.App != nil
}

// With closeStreams marking the resource gone under the same lock, a stream admitted before
// app.delete can never register after it.
func (m *Manager) register(id string, close func()) (unregister func(), ok bool) {
	return m.registerGuest(id, "", "", close)
}

func (m *Manager) registerGuest(id, via, sub string, close func()) (unregister func(), ok bool) {
	ls := &liveStream{close: close, via: via, sub: sub}
	m.strMu.Lock()
	defer m.strMu.Unlock()
	if m.gone[id] || m.closed {
		return nil, false
	}
	if m.streams[id] == nil {
		m.streams[id] = map[*liveStream]struct{}{}
	}
	m.streams[id][ls] = struct{}{}
	return func() {
		m.strMu.Lock()
		delete(m.streams[id], ls)
		if len(m.streams[id]) == 0 {
			delete(m.streams, id)
		}
		m.strMu.Unlock()
	}, true
}

func (m *Manager) closeStreams(id string, gone bool) {
	m.strMu.Lock()
	if gone {
		m.gone[id] = true
	}
	var fs []func()
	for ls := range m.streams[id] {
		fs = append(fs, ls.close)
	}
	if gone {
		delete(m.streams, id)
	}
	for k, t := range m.trans {
		if k.app == id {
			t.CloseIdleConnections()
			delete(m.trans, k)
		}
	}
	m.strMu.Unlock()
	if gone {
		m.appGone(id)
	}
	var wg sync.WaitGroup
	for _, f := range fs {
		wg.Add(1)
		go func() { defer wg.Done(); f() }()
	}
	wg.Wait()
}

func (m *Manager) transport(key transKey, g loopback.Guard) (*http.Transport, bool) {
	if m.hooks.onePool {
		key = transKey{app: key.app}
	}
	m.strMu.Lock()
	defer m.strMu.Unlock()
	if m.gone[key.app] || m.closed {
		return nil, false
	}
	if t := m.trans[key]; t != nil {
		return t, true
	}
	t := loopback.NewTransport(g)
	m.trans[key] = t
	return t, true
}

func (m *Manager) hasTransport(id string) bool {
	m.strMu.Lock()
	defer m.strMu.Unlock()
	for k := range m.trans {
		if k.app == id {
			return true
		}
	}
	return false
}

func (m *Manager) Close() {
	m.strMu.Lock()
	if m.closed {
		m.strMu.Unlock()
		return
	}
	m.closed = true
	var fs []func()
	for _, set := range m.streams {
		for ls := range set {
			fs = append(fs, ls.close)
		}
	}
	for k, t := range m.trans {
		t.CloseIdleConnections()
		delete(m.trans, k)
	}
	m.strMu.Unlock()
	var wg sync.WaitGroup
	for _, f := range fs {
		wg.Add(1)
		go func() { defer wg.Done(); f() }()
	}
	wg.Wait()
	m.stopViews()
	m.closeCopies(m.closeWait)
	// Bounded: an attach client that cannot be reaped must not keep a revoked engine from exiting.
	released := make(chan struct{})
	go func() { m.attWG.Wait(); m.bgWG.Wait(); close(released) }()
	select {
	case <-released:
	case <-time.After(m.closeWait):
		log.Printf("resources: closing without the release of every terminal attachment after %v", m.closeWait)
	}
	if m.cfg.Journal != nil {
		m.cfg.Journal.Close()
	}
}
