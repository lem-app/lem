// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"net/http"
	"reflect"
	"slices"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/agentsetup"
	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/screen"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type AppUpstream = loopback.Upstream

type Config struct {
	MachineID string
	Owner     protocol.Principal
	// Operation grants expire in CP time.
	CPNow func() (time.Time, bool)
	// Without it no guest is admitted to an app. Unset: never.
	AppSharing func() bool
	// Where the agents' helpers find the engine; "" takes none.
	AgentSocket string
	// Where a program's helper asks for a web page to be opened; "" takes none.
	OpenSocket string
	// Whether the owner's account has the agent view. Unset: no.
	AgentView func() bool
	// Told when an agent's session in a terminal has waited for its owner, or has ended a long
	// turn (agent.NeedsYou, agent.Done). Unset: nobody is.
	Attention func(terminal, why string)
	// Keeps the browsers of the owner's that are told so by push. Unset: none is.
	Push agent.Pusher

	Store   *state.Store
	Opened  state.Opened
	Journal *state.Journal

	EngineUID uint32
	ProcRoot  string
	// Whoever runs the terminal holder. Without one there are no terminals: every terminal
	// operation is refused, and the capability says why.
	Holder Holder

	Origins Origins

	// The release this engine runs, X.Y.Z[-rc.N], and what starts an update to another once
	// the engine's own rule (selfupdate.Check) passed. Either unset: machine.update is refused.
	EngineVersion func() string
	Update        func(ctx context.Context, version string) error

	// What puts the agent view's plugin into the user's coding agents (agentsetup.go), says which of
	// them there are, and reads what Claude Code calls its sessions (sessions.go). None: nothing does.
	AgentSetup agentsetup.Agents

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

// Holder is what the manager asks of whoever starts and watches the terminal holder.
type Holder interface {
	// The holder's provider. Reaching the holder, and starting it when it is not there, is
	// the provider's own business at each call.
	Provider() *ptyholder.Provider
	// f is called with every run of the holder found answering that is not the run found
	// before: terminals recorded under another run are gone. It must not block.
	OnRun(f func(ptyholder.Info))
	// What the holder that answers lacks (ptyholder.Info.Lacks); nil when none does.
	Lacks() []string
	// Ends a holder that lacks something, with every terminal in it, and has this engine's own
	// started; ptyholder.ErrNoHolder when none answers after.
	Restart(ctx context.Context) error
}

type Manager struct {
	cfg       Config
	shown     shownPlan
	terminals provider.TerminalProvider
	apps      provider.UpstreamResolver

	// Idempotency lookup, busy check and first persist happen under opMu; never held while
	// waiting on a provider.
	opMu       sync.Mutex
	active     map[string]string
	creating   map[string]creation
	appsReady  bool
	termsReady bool
	adopt      bool

	// The last machine.update and its outcome: a resend of it is answered from here.
	updateMu              sync.Mutex
	updateKey, updateHash string
	updateOut             Outcome
	// When the last update was started, on the machine's clock.
	updateAt time.Time
	// Held while the holder restarts.
	holderMu sync.Mutex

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

	// The attachments of each terminal, and when one was last sized for an attachment that
	// found it at another's size.
	tsMu     sync.Mutex
	tstreams map[string]map[*TermStream]struct{}
	sizing   map[string]sizeTurn

	cpMu     sync.Mutex
	typists  map[string]int
	resuming map[string]*time.Timer
	cpClosed bool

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
	shareGone     func(id string, listed bool) bool
	proven        Proven

	who    map[string]map[uint64]presence
	whoSeq uint64
	// Guests' readings of a terminal's agent, by whom, under attMu.
	guestAgents map[string]map[*agent.Sub]string
	// The terminals whose multiplexer's focus is followed. Taken before the hub's lock.
	followMu sync.Mutex
	follows  map[string]*follower
	// The panes an agent was linked in, by their keys.
	panes map[string]linkedPane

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

	agents *agent.Hub
	opens  opens

	hooks hooks
}

// A create that runs has no row yet.
type creation struct {
	kind  resource.Kind
	label string
}

type hooks struct {
	beforeNewSession func() error
	afterNewSession  func() error
	running          func(resource.OpKind)
	afterAdmitApp    func()
	release          func()
	holdNotes        bool
	// Faults for the tests of the controls they take away: a view attachment given a
	// subscription that can type, and a copy given to whoever's subscription it came on.
	viewAsTypist bool
	noCopyPolicy bool
	// A shorter wait between two sizes forced on one terminal.
	reassertGap time.Duration
	// Shorter waits and smaller bounds, for the tests of them.
	noticeEvery   time.Duration
	snapshotStall time.Duration
	snapshotFirst time.Duration // both, or neither
	snapshotRate  int64
	copyWindow    time.Duration

	resolveProgram func(t loopback.Tables, root string, uid uint32, rows []loopback.Socket) ([32]byte, error)
	onePool        bool
	noProgramPin   bool
	noRevokeClose  bool
	everyCheck     bool
	appRateKey     bool
	onTables       func()
	// Runs a hold's sweep of the guest's streams, which it may delay.
	heldSweep func(sweep func())
}

// How long each part of the engine's stop waits at most for what may never end. Well past the 3 s
// ShellHandler.Close takes at most to kill an attach client.
const CloseWait = 10 * time.Second

var errKilled = errors.New("resources: killed (test hook)")

var errClosed = resource.Errorf(resource.ErrUnavailable, "engine is shutting down", "")

type liveStream struct {
	close    func()
	via, sub string
}

// Per principal: an app that authenticates the TCP connection (NTLM, Negotiate) must never
// serve a guest on the owner's connection.
type transKey struct{ app, sub, via string }

// With the holder unreachable, terminal operations are refused until Run's reconciler completes the pass.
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
	m := &Manager{
		cfg:       cfg,
		terminals: cfg.terminals,
		apps:      cfg.apps,
		active:    map[string]string{},
		creating:  map[string]creation{},
		attached:  map[string]int{},
		who:       map[string]map[uint64]presence{},
		notes:     map[string]*noteQueue{},
		streams:   map[string]map[*liveStream]struct{}{},
		trans:     map[transKey]*http.Transport{},
		appWho:    map[string]map[lease]appUse{},
		held:      map[string]string{},
		checked:   map[checkKey]time.Time{},
		progs:     map[string][]progEntry{},
		gone:      map[string]bool{},
		seenOpens: map[string]bool{},
		typists:   map[string]int{},
		tstreams:  map[string]map[*TermStream]struct{}{},
		sizing:    map[string]sizeTurn{},
		resuming:  map[string]*time.Timer{},
		changes:   make(chan struct{}, 1),
		kick:      make(chan struct{}, 1),
		adopt:     cfg.Opened.Lost,
		origins:   cfg.Origins,
		closeWait: CloseWait,

		guestAgents: map[string]map[*agent.Sub]string{},
		follows:     map[string]*follower{},
		panes:       map[string]linkedPane{},
		opens: opens{pages: map[string]map[lease]*OpenPage{}, asks: map[string]*openAsk{},
			spent: map[string]openBudget{}},
	}
	cfg.Store.OnEnded(m.machinesEnded)
	m.agents = agent.NewHub(m.agentView)
	m.agents.OnAttention(cfg.Attention)
	if cfg.Push != nil {
		m.agents.OnPush(cfg.Push)
	}
	if m.apps == nil {
		m.apps = loopback.Resolver{ProcRoot: cfg.ProcRoot}
	}
	if m.terminals == nil {
		if cfg.Holder == nil {
			m.terminals = noHolder{}
		} else {
			m.terminals = cfg.Holder.Provider()
			// Its terminals went with the run before: the reconciler says so now, not at its
			// next tick. Only a kick: this runs on the caller's goroutine.
			cfg.Holder.OnRun(func(ptyholder.Info) {
				m.kickReconcile()
				m.notify()
			})
		}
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

// HolderArgs is what a holder is started with, before its socket's path, to hold its
// terminals' screens within lim.
func HolderArgs(lim screen.Limits) []string { return ptyholder.LimitArgs(lim) }

// noHolder is the terminal provider of an engine that was given no holder: it has no
// terminals and says so.
type noHolder struct{}

var errNoHolder = resource.Errorf(resource.ErrUnavailable, "terminal service is not running", "")

func (noHolder) Capabilities(context.Context) provider.Capabilities {
	return provider.Capabilities{Provider: "holder", Reason: "terminal service is not running", Has: map[provider.Capability]bool{}}
}
func (noHolder) Create(context.Context, string, resource.TerminalSpec) (resource.TerminalStatus, error) {
	return resource.TerminalStatus{}, errNoHolder
}
func (noHolder) Observe(context.Context, map[string]resource.TerminalLocal) (map[string]resource.TerminalStatus, []string, error) {
	return nil, nil, errNoHolder
}
func (noHolder) Stop(context.Context, string) error { return errNoHolder }
func (noHolder) Adopt(context.Context, string) (resource.TerminalStatus, error) {
	return resource.TerminalStatus{}, errNoHolder
}

func (m *Manager) Run(ctx context.Context) {
	if m.cfg.AgentSocket != "" {
		served := make(chan struct{})
		go func() { defer close(served); m.serveAgents(ctx) }()
		defer func() { <-served }()
	}
	if m.HasOpens() {
		served := make(chan struct{})
		go func() { defer close(served); m.serveOpens(ctx) }()
		defer func() { <-served }()
	}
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
	if !due && !m.cfg.Store.MachinesDue() {
		return
	}
	if err := m.cfg.Store.Update(func(*state.State) error { return nil }); err != nil {
		log.Printf("resources: prune expired shares: %v", err)
		return
	}
	if due {
		m.notify()
		m.endRevokedGuests()
	}
}

// LookForEnds is the look the loop takes every ReconcileInterval, for a caller that cannot wait for it.
func (m *Manager) LookForEnds() { m.pruneExpiredShares() }

func (m *Manager) machinesEnded() {
	m.notify()
	m.sharesDidChange()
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
	changed, accessChanged := false, false
	err := m.cfg.Store.Update(func(st *state.State) error {
		before, beforeShares, rev := m.items(st), append([]state.Share(nil), st.Shares...), st.AccessRev
		grants, links := slices.Clone(st.MachineGrants), slices.Clone(st.Links)
		if err := fn(st); err != nil {
			return err
		}
		// Store.Update prunes after fn; do it here too so this write's comparison sees it.
		st.PruneShares()
		st.PruneMachines()
		accessChanged = !reflect.DeepEqual(beforeShares, append([]state.Share(nil), st.Shares...))
		if !slices.Equal(grants, st.MachineGrants) || !slices.EqualFunc(links, st.Links, sameLink) {
			accessChanged = true
		}
		if accessChanged || rev != st.AccessRev || !reflect.DeepEqual(before, m.items(st)) {
			st.InventorySeq++
			changed = true
		}
		return nil
	})
	if err == nil && changed {
		m.notify()
	}
	if err == nil && accessChanged {
		m.sharesDidChange()
	}
	return err
}

func sameLink(a, b state.Link) bool { return a.ID == b.ID && a.NotAfter.Equal(b.NotAfter) && a.Same(b) }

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

// terminalsHere are the ids of the terminals that have not ended.
func (m *Manager) terminalsHere() (ids []string) {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return nil
	}
	for _, r := range st.Resources {
		if r.Terminal != nil && active(r) {
			ids = append(ids, r.Ref.ID)
		}
	}
	return ids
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
	return r.App != nil || r.Service != nil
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
	m.closeCopies()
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
