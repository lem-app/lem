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
	"log"
	"net/http"
	"os"
	"os/user"
	"reflect"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/agent/resources/loopback"
	"github.com/lem-app/lem/internal/agent/resources/provider"
	"github.com/lem-app/lem/internal/agent/resources/resource"
	"github.com/lem-app/lem/internal/agent/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Config is what main supplies (see the package doc for the wiring).
type Config struct {
	MachineID string             // enrollment machine_id
	Owner     protocol.Principal // pinned at enrollment; Verifier.Owner()
	// CPNow is control-plane time (PermitVerifier.CPNow): operation grants
	// expire in CP time (Grant.NotAfter).
	CPNow func() (time.Time, bool)

	Store   *state.Store
	Opened  state.Opened
	Journal *state.Journal

	Terminals provider.TerminalProvider
	Apps      provider.UpstreamResolver
	AgentUID  uint32
	ProcRoot  string // "/proc" when empty

	ReconcileInterval time.Duration // 30 s
	Debounce          time.Duration // 1 s
	MaxAttachments    int           // 8 per terminal
	Now               func() time.Time
}

// Manager is the façade. All methods are safe for concurrent use.
type Manager struct {
	cfg Config

	// opMu orders operation bookkeeping: idempotency lookup, the busy
	// check and the first persist happen under it. Never held while
	// waiting on a provider.
	opMu   sync.Mutex
	active map[string]string // resource id -> active op id
	ready  bool              // restart reconciliation done (§3.4)
	adopt  bool              // state was lost: adopt orphans (§8)

	attMu    sync.Mutex
	attached map[string]int // terminal id -> live attachments

	strMu   sync.Mutex
	streams map[string]map[*liveStream]struct{} // resource id -> open streams
	trans   map[string]*http.Transport          // app id -> transport

	notifyMu sync.Mutex
	timer    *time.Timer
	changes  chan struct{}

	reconcileMu sync.Mutex
	kick        chan struct{}

	hooks hooks
}

// hooks are fault-injection points for tests. A hook that returns an
// error aborts ApplyOperation as if the agent had been killed there.
type hooks struct {
	beforeNewSession func() error
	afterNewSession  func() error
	running          func(resource.OpKind) // called while an operation is active
}

var errKilled = errors.New("resources: killed (test hook)")

type liveStream struct{ close func() }

// New builds the manager and runs restart reconciliation (§3.4) and, after
// state loss, adoption (§8), before it accepts any operation. If tmux is
// unreachable now, operations are refused as unavailable until Run's
// reconciler completes the pass.
func New(ctx context.Context, cfg Config) (*Manager, error) {
	if cfg.Store == nil || cfg.Terminals == nil || cfg.Apps == nil || cfg.CPNow == nil || cfg.MachineID == "" {
		return nil, fmt.Errorf("resources: Store, Terminals, Apps, CPNow and MachineID are required")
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
	m := &Manager{
		cfg:      cfg,
		active:   map[string]string{},
		attached: map[string]int{},
		streams:  map[string]map[*liveStream]struct{}{},
		trans:    map[string]*http.Transport{},
		changes:  make(chan struct{}, 1),
		kick:     make(chan struct{}, 1),
		adopt:    cfg.Opened.Lost,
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

// Run reconciles every ReconcileInterval and after each operation, and
// prunes the journal daily, until ctx ends.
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
	}
}

// Changes fires (debounced) when the inventory changed; send Snapshot.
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

// update wraps Store.Update: if the inventory the control plane would see
// changed, inventory_seq is bumped in the same write and a snapshot is
// scheduled (§8 reconciler).
func (m *Manager) update(fn func(*state.State) error) error {
	changed := false
	err := m.cfg.Store.Update(func(st *state.State) error {
		before := m.items(st)
		if err := fn(st); err != nil {
			return err
		}
		if !reflect.DeepEqual(before, m.items(st)) {
			st.InventorySeq++
			changed = true
		}
		return nil
	})
	if err == nil && changed {
		m.notify()
	}
	return err
}

func (m *Manager) journal(e state.Entry) {
	if m.cfg.Journal == nil {
		return
	}
	e.Time = m.cfg.Now().UTC()
	if err := m.cfg.Journal.Append(e); err != nil {
		log.Printf("resources: journal: %v", err)
	}
}

// Hello is what hello needs from the resource side.
type Hello struct {
	StateID      string
	InventorySeq uint64
	Degraded     string // "", "state_lost" or "newer_schema"
	Capabilities []wire.Capability
}

// Hello returns hello's resource fields. While degraded by a newer schema
// there is no state_id of this binary's to report; a fresh random one is
// returned so the message stays well-formed, and degraded says why.
func (m *Manager) Hello(ctx context.Context) Hello {
	h := Hello{Capabilities: []wire.Capability{
		m.cfg.Terminals.Capabilities(ctx).Wire(),
		m.cfg.Apps.Capabilities(ctx).Wire(),
		hostCapabilities().Wire(),
	}}
	st := m.cfg.Store.Snapshot()
	switch {
	case st == nil:
		h.StateID, h.Degraded = state.NewStateID(), state.DegradedNewerSchema
	default:
		h.StateID, h.InventorySeq = st.StateID, st.InventorySeq
		if m.cfg.Opened.Lost {
			h.Degraded = state.DegradedStateLost
		}
	}
	return h
}

// hostCapabilities reports linger (§11): without it the agent and every
// shell stop at logout, and the dashboard says so.
func hostCapabilities() provider.Capabilities {
	c := provider.Capabilities{Provider: "host", Available: true, Has: map[provider.Capability]bool{}}
	if u, err := user.Current(); err == nil {
		if _, err := os.Stat("/var/lib/systemd/linger/" + u.Username); err == nil {
			c.Has["host.linger"] = true
		}
	}
	return c
}

// HelloAck persists hello_ack.policy_epoch; it only ever raises it. Call
// PermitVerifier.PolicyChanged afterwards.
func (m *Manager) HelloAck(epoch uint64) error { return m.cfg.Store.RaiseEpoch(epoch) }

// PolicyRevoke persists policy.revoke. Call PermitVerifier.PolicyChanged
// afterwards: the verifier then closes the revoked leases, and with them
// every stream opened under them.
func (m *Manager) PolicyRevoke(epoch uint64, permitIDs []string, cpNow time.Time) error {
	return m.cfg.Store.Revoke(epoch, permitIDs, cpNow)
}

// ResourceExists is VerifierConfig.Resources: ref names an existing,
// active resource of its kind. While degraded nothing can be known, so it
// answers for any well-formed ID and the stream open then fails
// state_unavailable (T29).
func (m *Manager) ResourceExists(ref protocol.Ref) bool {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return resource.ValidRef(ref)
	}
	i := st.Find(ref.ID)
	return i >= 0 && st.Resources[i].Ref.Kind == ref.Kind && active(st.Resources[i])
}

// active: a terminal that is not ended, or any app row.
func active(r state.Resource) bool {
	if r.Terminal != nil {
		return !r.Terminal.Status.State.Ended()
	}
	return r.App != nil
}

func (m *Manager) register(id string, close func()) (unregister func()) {
	ls := &liveStream{close: close}
	m.strMu.Lock()
	if m.streams[id] == nil {
		m.streams[id] = map[*liveStream]struct{}{}
	}
	m.streams[id][ls] = struct{}{}
	m.strMu.Unlock()
	return func() {
		m.strMu.Lock()
		delete(m.streams[id], ls)
		if len(m.streams[id]) == 0 {
			delete(m.streams, id)
		}
		m.strMu.Unlock()
	}
}

// closeStreams ends every stream on a resource (terminal.stop, app.delete).
func (m *Manager) closeStreams(id string) {
	m.strMu.Lock()
	var fs []func()
	for ls := range m.streams[id] {
		fs = append(fs, ls.close)
	}
	if t := m.trans[id]; t != nil {
		t.CloseIdleConnections()
		delete(m.trans, id)
	}
	m.strMu.Unlock()
	var wg sync.WaitGroup
	for _, f := range fs {
		wg.Add(1)
		go func() { defer wg.Done(); f() }()
	}
	wg.Wait()
}

func (m *Manager) transport(id string, g loopback.Guard) *http.Transport {
	m.strMu.Lock()
	defer m.strMu.Unlock()
	if t := m.trans[id]; t != nil {
		return t
	}
	t := loopback.NewTransport(g)
	m.trans[id] = t
	return t
}

// Close ends every stream.
func (m *Manager) Close() {
	m.strMu.Lock()
	ids := make([]string, 0, len(m.streams))
	for id := range m.streams {
		ids = append(ids, id)
	}
	m.strMu.Unlock()
	for _, id := range ids {
		m.closeStreams(id)
	}
}
