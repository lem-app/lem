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

// TerminalStream is an admitted terminal attachment (OpenTerminalStream).
type TerminalStream = attach.Stream

// AppUpstream is an admitted app stream's upstream (OpenAppStream).
type AppUpstream = loopback.Upstream

// Units holds the unit and tmux.conf templates the installer places
// (internal/tmux/units): lem-tmux.service, lem-engine.service, tmux.conf.
var Units = tmux.Units

// Config is what main supplies (see the package doc for the wiring). The
// providers are built from it: they are internal, so the Manager is the
// only way to reach a terminal or an app upstream.
type Config struct {
	MachineID string             // enrollment machine_id
	Owner     protocol.Principal // pinned at enrollment; Verifier.Owner(); Issuer is cp_origin
	// CPNow is control-plane time (PermitVerifier.CPNow): operation grants
	// expire in CP time (Grant.NotAfter).
	CPNow func() (time.Time, bool)
	// AppSharing is whether the control session negotiated sharing apps,
	// version 4 (PermitVerifier.AppSharing): without it no guest is
	// admitted to an app here either (ADR-0013 §10.1). Unset: never.
	AppSharing func() bool

	Store   *state.Store
	Opened  state.Opened
	Journal *state.Journal

	EngineUID uint32
	TmuxBin   string // "" means the tmux found on PATH
	TmuxSock  string // "" means tmux.DefaultSocket(): %t/lem-tmux/tmux.sock (lem-tmux.service), on darwin $LEM_TMUX_SOCK
	ProcRoot  string // "/proc" when empty

	// Origins is the engine's configuration of resource origins (ADR-0003
	// §3), from which each app's own origin is computed for the Origin
	// rule.
	Origins Origins

	ReconcileInterval time.Duration // 30 s
	Debounce          time.Duration // 1 s
	MaxAttachments    int           // 8 per terminal
	Now               func() time.Time

	// Set by tests in this package only.
	terminals    provider.TerminalProvider
	apps         provider.UpstreamResolver
	maxResources int
	// selfPID is the process whose sockets app.discover leaves out: the
	// engine's own (os.Getpid()) when 0, none when negative.
	selfPID int
	// discover is app.discover's scan: loopback.Discover when nil. Tests
	// count its calls (the scan is every table read and title dial).
	discover func(context.Context, loopback.DiscoverRequest) ([]loopback.Discovered, bool, error)
}

// Manager is the façade. All methods are safe for concurrent use.
type Manager struct {
	cfg       Config
	terminals provider.TerminalProvider
	apps      provider.UpstreamResolver

	// opMu orders operation bookkeeping: idempotency lookup, the busy
	// check and the first persist happen under it. Never held while
	// waiting on a provider.
	opMu       sync.Mutex
	active     map[string]string // resource id -> active op id
	creating   map[string]string // app id -> label, while its app.create runs (names.go)
	appsReady  bool              // restart reconciliation of app operations done (§3.4)
	termsReady bool              // ... and of terminal operations (needs tmux)
	adopt      bool              // state was lost: adopt orphans (§8)

	attMu    sync.Mutex
	attached map[string]int // terminal id -> live attachments
	attWG    sync.WaitGroup // one per live attachment, until its release ran

	// bgWG is one per inventory_seq write in flight outside an operation
	// (bumpSeq): Close waits for them, so nothing is written after it.
	bgWG sync.WaitGroup

	strMu   sync.Mutex
	streams map[string]map[*liveStream]struct{} // resource id -> open streams
	trans   map[transKey]*http.Transport        // (app, principal) -> transport
	gone    map[string]bool                     // stopped terminals and deleted apps: no new stream
	closed  bool
	// closeWait bounds Close's wait for the attachments' releases.
	closeWait time.Duration

	// Program copy (copies.go): one watch per terminal with attachments.
	cpMu    sync.Mutex
	copies  map[string]*copyWatch
	typists map[string]int // guest "Can type" attachments: no watch while any
	// resuming: the last typist detached; the watch starts when the timer
	// fires (copyResumeDelay), not before.
	resuming map[string]*time.Timer
	cpClosed bool
	cpWG     sync.WaitGroup

	jMu       sync.Mutex
	seenOpens map[string]bool // permit|resource whose app.open admission is journalled

	notifyMu sync.Mutex
	timer    *time.Timer
	changes  chan struct{}

	reconcileMu sync.Mutex
	kick        chan struct{}

	origMu  sync.Mutex
	origins Origins // SetOrigins; starts as Config.Origins

	shMu          sync.Mutex
	sharesChanged func() // OnSharesChanged

	// who is each terminal's live attachments (presence, ADR-0010 §7.3),
	// under attMu: terminal id -> attachment -> who and how.
	who    map[string]map[uint64]presence
	whoSeq uint64

	// views is every open view attachment, and viewGuard whether the
	// guard that checks the bindings while there is one runs (views.go).
	viewMu    sync.Mutex
	views     map[*attach.Stream]struct{}
	viewGuard bool
	// viewTerms is each terminal's open view attachments, which follow
	// its window's size while there are any (followViews, views.go).
	viewTerms map[string]map[*attach.Stream]struct{}
	// The guard and the followers run in viewWG; Close sets viewDone (no
	// more start) and cancels viewCtx, then waits for them (stopViews).
	viewDone   bool
	viewWG     sync.WaitGroup
	viewCtx    context.Context
	viewCancel context.CancelFunc

	// notes is each terminal's join lines: what was shown, what changed
	// since (shares.go). Under noteMu; taken after attMu when both are.
	noteMu sync.Mutex
	notes  map[string]*noteQueue

	// Sharing apps (appshare.go). appWho is each app's connections that
	// have had a stream admitted (presence), under attMu. held is each held
	// grant's app, and checked each (app, share)'s last program check at a
	// guest's stream open, under pinMu. progs is each app's recent program
	// resolves, under resolveMu, which also orders the resolves.
	appWho    map[string]map[lease]appUse
	pinMu     sync.Mutex
	held      map[string]string
	checked   map[checkKey]time.Time
	resolveMu sync.Mutex
	progs     map[string][]progEntry

	hooks hooks
}

// hooks are fault-injection points for tests. A hook that returns an
// error aborts ApplyOperation as if the engine had been killed there.
type hooks struct {
	beforeNewSession func() error
	afterNewSession  func() error
	running          func(resource.OpKind) // called while an operation is active
	afterAdmitApp    func()                // between admission and registration of an app stream
	release          func()                // at the start of an attachment's release
	copied           func(id string)       // after a program copy was handed to a terminal's attachments
	noViewStream     bool                  // a view attachment without layer 1 (S-06: each layer alone)
	viewAtSYNSize    bool                  // a view attachment opens at its SYN's size (the control removed)
	noViewGuard      bool                  // no check of the bindings while a view attachment is open (the control removed)
	noViewFollow     bool                  // a view attachment keeps the size it opened at (the control removed)
	holdNotes        bool                  // no join line is scheduled: the test takes them (takeNoteLine)

	// resolveProgram replaces loopback.ProgramDigest (tests count the
	// scans, or make one fail).
	resolveProgram func(t loopback.Tables, root string, uid uint32, rows []loopback.Socket) ([32]byte, error)
	onePool        bool   // every principal's requests share one pool per app (the control removed)
	noProgramPin   bool   // guests are never checked against the program pin (the control removed)
	noRevokeClose  bool   // a revoked share's open guest streams are left to the verifier (the control removed)
	everyCheck     bool   // every guest stream open checks the program (the rate limit removed)
	appRateKey     bool   // the stream-open check's rate limit is per app, not per share (the control removed)
	onTables       func() // at each read of the tables for a program check (tests count them)
}

// closeWait is Manager.closeWait: well past the 3 s ShellHandler.Close
// takes at most to kill an attach client.
const closeWait = 10 * time.Second

var errKilled = errors.New("resources: killed (test hook)")

// errClosed is returned by every write after Close.
var errClosed = resource.Errorf(resource.ErrUnavailable, "engine is shutting down", "")

// liveStream is one open stream: how to close it, and, for a guest's, the
// share it was admitted through (via) and the guest's user ID.
type liveStream struct {
	close    func()
	via, sub string
}

// transKey is an app's upstream pool for one principal (ADR-0013 §6.2,
// F2): a guest's request never rides a connection opened for the owner or
// another guest, so an app that authenticates the TCP connection (NTLM,
// Negotiate) cannot serve a guest on the owner's. via is a guest's share.
type transKey struct{ app, sub, via string }

// New builds the providers and the manager, and runs restart
// reconciliation (§3.4) and, after state loss, adoption (§8), before it
// accepts any operation. If tmux is unreachable now, terminal operations
// are refused as unavailable until Run's reconciler completes the pass;
// app operations need no tmux.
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
			bin = "tmux" // Capabilities then reports "tmux >= 3.2 not found"
		}
	}
	sock := cfg.TmuxSock
	if sock == "" {
		sock = tmux.DefaultSocket()
	}
	return tmux.New(tmux.Config{Runner: &tmux.ExecRunner{Bin: bin, Sock: sock}, Bin: bin, Sock: sock, User: acct}), nil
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
		m.pruneExpiredShares()
		m.recheckHeld()
	}
}

// pruneExpiredShares writes the state once a share or tombstone it holds
// has passed its not_after, so that the write drops it (Store.Update,
// State.PruneExpired) with no other change to wait for.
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

func (m *Manager) isClosed() bool {
	m.strMu.Lock()
	defer m.strMu.Unlock()
	return m.closed
}

// update wraps Store.Update: if the inventory the control plane would see
// changed, inventory_seq is bumped in the same write and a snapshot is
// scheduled (§8 reconciler). After Close nothing is written.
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
		// Store.Update prunes the shares of an ended resource after fn;
		// do it here too, so that this write's comparison sees it.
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

// Hello is what hello needs from the resource side.
type Hello struct {
	StateID      string
	InventorySeq uint64
	Degraded     string // "", "state_lost" or "newer_schema"
	Capabilities []wire.Capability
}

// Hello returns hello's resource fields. While degraded by a newer schema
// the state_id is the stored one, peeked without a full parse, so every
// reconnect reports the same lineage (review 1 S8); if the stored one is
// not a well-formed id16, a sentinel derived from the machine ID is used,
// equally stable.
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

// sentinelStateID is a stable id16 for a degraded engine whose stored
// state_id cannot be read: SHA-256(D("lem-degraded-state-id-v1") ‖
// machine_id), first 16 bytes.
func sentinelStateID(machineID string) string {
	sum := sha256.Sum256(append([]byte("lem-degraded-state-id-v1\x00"), machineID...))
	return base64.RawURLEncoding.EncodeToString(sum[:16])
}

// hostCapabilities reports linger (§11): without it the engine and every
// shell stop at logout, and the dashboard says so. On darwin it is never
// set, which is the truth: macOS has no per-user linger (ADR-0008 §6.3).
func hostCapabilities() provider.Capabilities {
	c := provider.Capabilities{Provider: "host", Available: true, Has: map[provider.Capability]bool{}}
	if lingerEnabled() {
		c.Has["host.linger"] = true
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

// ResourceNamed is VerifierConfig.Named: ref names a resource of its kind
// in any state, one that holds a name (a stopped or exited terminal
// included; a quarantined row is not one). While degraded it answers as
// ResourceExists, and the rename then fails state_unavailable.
func (m *Manager) ResourceNamed(ref protocol.Ref) bool {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return resource.ValidRef(ref)
	}
	i := st.Find(ref.ID)
	return i >= 0 && st.Resources[i].Ref.Kind == ref.Kind
}

// OperationReplay is VerifierConfig.Replay (S2): true only when the
// enrolled owner p resends exactly a finished operation it made, with
// the same key, the same RequestHash and the same target, so that the
// verifier lets the resend through to ApplyOperation, which returns the
// existing operation. Anything else is still refused at §8.3 item 8.
func (m *Manager) OperationReplay(p protocol.Principal, opKey string, reqHash [32]byte, res protocol.Ref) bool {
	st := m.cfg.Store.Snapshot()
	if st == nil || p != m.cfg.Owner {
		return false
	}
	op := findByKey(st, resource.PrincipalString(p), opKey)
	return op != nil && op.State.Finished() && op.RequestHash == resource.Hash(reqHash) && op.Target == res
}

// findByKey is the idempotency lookup: (principal, key) is unique.
func findByKey(st *state.State, principal, key string) *resource.Operation {
	for i := range st.Operations {
		if st.Operations[i].Principal == principal && st.Operations[i].Key == key {
			return &st.Operations[i]
		}
	}
	return nil
}

// active: a terminal that is not ended, or any app row.
func active(r state.Resource) bool {
	if r.Terminal != nil {
		return !r.Terminal.Status.State.Ended()
	}
	return r.App != nil
}

// register adds a stream to its resource. It refuses (ok false) a
// resource that has been stopped or deleted, or a closed manager: the
// caller then closes the new stream. This, with closeStreams marking the
// resource gone under the same lock, closes the window in which a stream
// admitted before app.delete was registered after it (review 1 S1).
func (m *Manager) register(id string, close func()) (unregister func(), ok bool) {
	return m.registerGuest(id, "", "", close)
}

// registerGuest is register for a stream admitted through share via (""
// for the owner's) to the guest sub: revocation and a held grant close it
// (appshare.go).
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

// closeStreams ends every stream on a resource. gone marks the resource
// so that no stream can be registered on it again (terminal.stop,
// app.delete).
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
		delete(m.streams, id) // no stream can be registered on it again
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

// transport returns the transport of key, the app's pool for one
// principal, or ok false for a deleted app (no transport is re-created for
// it). g is its guard when it is made: a guest's carries the program check
// (Guard.Program), which reads the share's pin at each dial.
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

// hasTransport reports whether any pool of app id is held (tests).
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

// Close ends every stream, waits until every attachment's release has run
// (each writes state), and refuses every later write (review 1 S3).
func (m *Manager) Close() {
	m.strMu.Lock()
	if m.closed {
		m.strMu.Unlock()
		return
	}
	m.closed = true // from here: no stream registers, nothing is written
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
	// Bounded (owner's checks 2026-12-01, F8): an attach client that cannot
	// be reaped must not keep a revoked engine from exiting. Every stream is
	// closed and every client killed by now, and update refuses a release's
	// write once closed is set.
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
