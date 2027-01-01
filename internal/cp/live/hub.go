// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The hub holds only in-memory routing state: a restart of the control plane ends every
// connection within its lease, and nothing else.
package live

import (
	"context"
	"log/slog"
	"net/http"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/reports"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type Timing struct {
	Challenge      time.Duration
	AckDeadline    time.Duration
	Hello          time.Duration
	AuthTotal      time.Duration // pings do not extend it
	Handshake      time.Duration
	Idle           time.Duration
	SessionMax     time.Duration
	DuplicatePing  time.Duration
	LeaseExtend    time.Duration
	Lease          time.Duration
	ShareGrant     time.Duration
	ShareSweep     time.Duration
	GuestOpenGrace time.Duration
	ConfirmHold    time.Duration
	RestartProbe   time.Duration
	// How long a machine that has not said where it stands with Lock is kept offline for it.
	LockPlace time.Duration
}

var DefaultTiming = Timing{
	Challenge:      30 * time.Second,
	AckDeadline:    10 * time.Second,
	Hello:          10 * time.Second,
	AuthTotal:      60 * time.Second,
	Handshake:      protocol.HandshakeDeadline,
	Idle:           90 * time.Second,
	SessionMax:     24 * time.Hour,
	DuplicatePing:  5 * time.Second,
	LeaseExtend:    protocol.LeaseExtendInterval,
	Lease:          protocol.LeaseDuration,
	ShareGrant:     15 * time.Second,
	ShareSweep:     5 * time.Second,
	GuestOpenGrace: 10 * time.Second,
	ConfirmHold:    2 * time.Minute,
	LockPlace:      LockPlaceWait,
}

const (
	MaxICEPerCID = wire.MaxICEPerCID // counted again from each restart
	// One offer and one answer per connection, and per ICE restart round.
	MaxSDPPerCID    = 1
	RestartEvery    = 5 * time.Second
	RestartInFlight = 10 * time.Second
	// Each restart mints servers, and passes none of the limits a new connection does. One that
	// completes is given back here, not in the machine's.
	RestartsPerConn = 6
	// Of its owner's connections, and as many of its guests' together, in the same window: what the
	// 64 connections an engine holds may ask for if no restart completes.
	RestartsPerMachine = 64 * RestartsPerConn
	RestartProbe       = 2 * time.Second
	// Repeated probes would keep the socket's connections' extension suspended, and fish for a late pong.
	RestartProbeCooldown = 10 * time.Second
	DisconnectedEvery    = 5 * time.Second
	// The reconnect cap is the dashboard's: only it can tell an automatic reconnect from a reload.
	// This ceiling only stops a script looping on POST /v1/connections.
	ConnectsPerResource   = 12
	ReconnectWindow       = 5 * time.Minute
	connectsPerUserPerMin = 30
	connectsPerMachine    = 60 // per minute for its owner, and as many for its guests together
	opsPerUserPerMin      = 60
	// Lists of a machine's sessions, counted apart from the connections above.
	ListsPerUserPerMin = 24
	// Of a user on one machine. A permit waits up to one handshake deadline to be opened and the
	// engine another for an answer, so what can be pending there is two of these windows at most: 12
	// of the 16 lists an engine holds.
	ListsPerMachinePerMin = 6
	// Of a user, at once. With TURN URLs of both kinds, UDP and TCP or TLS, each holds two of the
	// user's 16 places on the relay, one an end, so terminals and apps keep half.
	RelayedLists = 4
	// Turning Lock on is at most five requests a machine, its secret and the operation included. This
	// has room for that on twenty machines, twice over, and for as much beside it as everything else is
	// allowed.
	locksPerUserPerMin = 300
	// lock.changes from a machine per minute. The most statements a lock can have, 1,281 at 64 to a
	// message, are 21; a copy full of the largest is 46, and the rest is asked for when the machine next
	// says where it stands. Each costs the check of the whole lock, about half a second for the longest.
	LockPartsPerMachine = 30
	// Of an account's machines together, so that one of them cannot spend what the others need.
	LockPartsPerUser = 60
	LockPlaceWait    = 5 * time.Second
	// machine.update per machine: a resend or two of one request, never a loop of restarts.
	UpdatesPerMachine  = 3
	UpdateWindow       = 10 * time.Minute
	AuthsPerNetPerMin  = 30  // per IPv4 address or IPv6 /64
	AuthsPerWidePerMin = 120 // per IPv4 /24 or IPv6 /48
	MaxHandshakes      = 256 // control sockets not yet at hello_ack
	MessagesPerMinute  = 1200
	SocketsPerSession  = 8
	// Some routes never get a final result. Past the cap a route goes; a page still waiting
	// resends and is answered from the engine's operation log.
	OpsPerSession = 32
)

type Router interface {
	HandleCookie(pattern string, h func(http.ResponseWriter, *http.Request, auth.Principal))
	HandleEngine(pattern string, h http.HandlerFunc)
	OriginAllowed(r *http.Request) bool
}

type Options struct {
	Config *config.Config
	DB     *store.DB
	Authz  authz.Authorizer
	Signer signing.Service
	TURN   *turn.Minter
	Relay  *relay.Ledger // nil = unlimited
	Now    func() time.Time
	Timing *Timing
	// Used only with sharing on. A nil step-up rule refuses every step-up; a nil
	// session principal means the owner always confirms.
	Entitlements     *entitlements.Lookup
	Reports          *reports.Intake
	StepUpFresh      func(store.Session) bool
	SessionPrincipal func(ctx context.Context, sid, user string) (auth.Principal, error)
	// The release this control plane offers now, X.Y.Z (server.EngineRelease): the one engine version it asks a machine below the sealed version to update to.
	// Empty: it asks for none.
	EngineRelease func() string
}

type Hub struct {
	cfg         *config.Config
	db          *store.DB
	az          authz.Authorizer
	signer      signing.Service
	turn        *turn.Minter
	relay       *relay.Ledger
	now         func() time.Time
	t           Timing
	ents        *entitlements.Lookup
	reports     *reports.Intake
	stepUpFresh func(store.Session) bool
	sessionAs   func(ctx context.Context, sid, user string) (auth.Principal, error)
	inviteFails *ratelimit.Window
	previews    *ratelimit.Window

	connectSpend     sync.Mutex // the check of the three below and the count in each, as one
	connectsUser     *ratelimit.Window
	connectsMachine  *ratelimit.Window
	connectsResource *ratelimit.Window
	listsUser        *ratelimit.Window // these two are checked and counted under mu, with the connection's record
	listsMachine     *ratelimit.Window
	restartsConn     *ratelimit.Window
	restartsMachine  *ratelimit.Window
	opsUser          *ratelimit.Window
	locksUser        *ratelimit.Window
	lockPartsMachine *ratelimit.Window
	lockPartsUser    *ratelimit.Window
	updatesMachine   *ratelimit.Window
	updateSend       sync.Mutex // the check of updatesMachine, the send and the count, as one
	engineRelease    func() string
	authsNet         *ratelimit.Window
	authsWide        *ratelimit.Window
	handshakes       atomic.Int32
	leaveKey         [32]byte
	acks             atomic.Uint64

	// accessWrite orders what is stored and what is remembered of the access between machines. It is
	// taken before mu, and held across the write.
	accessWrite sync.Mutex

	mu       sync.Mutex
	engines  map[string]*engineSession // machine ID → its routable session
	signedIn map[*engineSession]bool   // from hello_ack on, routable or not yet
	placed   map[*engineSession]bool   // those that said where they stand with Lock, routable or not yet
	browsers map[*browserSession]bool
	conns    map[string]*conn // cid
	ops      map[string]*op   // machine ID + "/" + request id
	opSeq    uint64
	pending  map[string][]revoked // machine ID → revocations its engine has not been sent
	live     map[*peer]bool
	closing  bool
	// Until the time given, reconciliation neither revokes these shares' grants nor marks them lost.
	confirming map[string]confirmHold
	granting   map[string]bool
	// heldMu is held only briefly. heldLocks order reconciliation's record of a share held with its
	// repin's clear, across their database writes; striped by share ID.
	heldMu            sync.Mutex
	heldSeen          map[string]uint64
	heldLocks         [64]sync.Mutex
	presence          map[string][]wire.Attachment
	access            map[string]*accessList // machine ID → its list, of this session or one before
	beforeOpSend      atomic.Pointer[func(*engineSession)]
	afterUpgrade      atomic.Pointer[func()]
	beforeAttach      atomic.Pointer[func()]
	beforeListed      atomic.Pointer[func()]
	beforeConfirm     atomic.Pointer[func(shareID string)]
	beforeEnd         atomic.Pointer[func(shareID string)]
	beforeActivate    atomic.Pointer[func(ctx context.Context, shareID string) context.Context]
	guestMinted       atomic.Pointer[func()]
	machineMinted     atomic.Pointer[func()]
	beforeReplace     atomic.Pointer[func(cid string)]
	ownerMinted       atomic.Pointer[func()]
	beforeTabRegister atomic.Pointer[func()]
	leaseChecked      atomic.Pointer[func()]
	restartProbed     atomic.Pointer[func(start bool)]
	restartChecked    atomic.Pointer[func()]
	frameQueried      atomic.Pointer[func()]
	speaks            atomic.Pointer[[]int] // in place of SupportedProto
	serving           sync.WaitGroup
	tabs              *tabs
	tabMux            *http.ServeMux
}

// Outlives the engine's control session (the host keeps connections across reconnects), and an
// established one its socket, as an orphan a restart may take back. ice, the counts and the
// restart's fields change under h.mu: read them under it.
type conn struct {
	cid, jti, machineID        string
	permit                     string
	shareID, ownerID, resource string
	holder                     holder
	// open sends a guest connection to no engine session but the one its permit was minted for.
	engineSeq  uint64
	guestLimit int64
	// Its answer had lock, so it knows a lock_code.
	readsLock             bool
	transport             string
	ice                   []wire.ICEServer
	created               time.Time
	extended              time.Time
	established           bool
	engineICE, browserICE int
	offers, answers       int
	// replaceUntil ends the window in which replaces may end an established connection;
	// never longer than RestartInFlight + RestartEvery.
	restarting   bool
	restartAt    time.Time
	admitting    bool // the restart begun last is still being checked
	lostAgain    bool // the host said so of the restart in flight
	round        int  // how many of its restarts were admitted
	replaceUntil time.Time
	disconnected time.Time
}

type revoked struct {
	jti string
	at  time.Time
}

type op struct {
	requestID, machineID, key, jti, sid string
	seq                                 uint64
	// Set for an operation the control plane sent itself. Buffered, one result.
	wait chan *wire.OperationResult
	// A request for the machine's secret, answered by secret.result alone.
	secret bool
	// A browser's question about the machine's lock, answered by lock.result alone.
	lock bool
	// The browser sent lock, so it knows a lock_code.
	readsLock bool
	// A machine.update in the clear to an engine below the sealed version, answered in the clear
	// with progress before its end.
	clear bool
}

func (o *op) routeKey() string { return o.machineID + "/" + o.requestID }

func New(o Options) *Hub {
	t := DefaultTiming
	if o.Timing != nil {
		t = *o.Timing
	}
	now := o.Now
	if now == nil {
		now = time.Now
	}
	if t.ShareGrant <= 0 {
		t.ShareGrant = DefaultTiming.ShareGrant
	}
	if t.ShareSweep <= 0 {
		t.ShareSweep = DefaultTiming.ShareSweep
	}
	if t.ConfirmHold <= 0 {
		t.ConfirmHold = DefaultTiming.ConfirmHold
	}
	if t.LockPlace <= 0 {
		t.LockPlace = DefaultTiming.LockPlace
	}
	if t.GuestOpenGrace <= 0 {
		t.GuestOpenGrace = DefaultTiming.GuestOpenGrace
	}
	return &Hub{
		cfg: o.Config, db: o.DB, az: o.Authz, signer: o.Signer, turn: o.TURN, relay: o.Relay, now: now, t: t,
		ents: o.Entitlements, reports: o.Reports, stepUpFresh: o.StepUpFresh, sessionAs: o.SessionPrincipal,
		access:           map[string]*accessList{},
		inviteFails:      ratelimit.New(InvitationFailures, InvitationFailureWindow),
		previews:         ratelimit.New(PreviewsPerAddr, time.Minute),
		confirming:       map[string]confirmHold{},
		heldSeen:         map[string]uint64{},
		granting:         map[string]bool{},
		presence:         map[string][]wire.Attachment{},
		connectsUser:     ratelimit.New(connectsPerUserPerMin, time.Minute),
		connectsMachine:  ratelimit.New(connectsPerMachine, time.Minute),
		connectsResource: ratelimit.New(ConnectsPerResource, ReconnectWindow),
		listsUser:        ratelimit.New(ListsPerUserPerMin, time.Minute),
		listsMachine:     ratelimit.New(ListsPerMachinePerMin, time.Minute),
		restartsConn:     ratelimit.New(RestartsPerConn, ReconnectWindow),
		restartsMachine:  ratelimit.New(RestartsPerMachine, ReconnectWindow),
		opsUser:          ratelimit.New(opsPerUserPerMin, time.Minute),
		locksUser:        ratelimit.New(locksPerUserPerMin, time.Minute),
		lockPartsMachine: ratelimit.New(LockPartsPerMachine, time.Minute),
		lockPartsUser:    ratelimit.New(LockPartsPerUser, time.Minute),
		updatesMachine:   ratelimit.New(UpdatesPerMachine, UpdateWindow),
		engineRelease:    o.EngineRelease,
		authsNet:         ratelimit.New(AuthsPerNetPerMin, time.Minute),
		authsWide:        ratelimit.New(AuthsPerWidePerMin, time.Minute),
		leaveKey:         token.Random32(),
		engines:          map[string]*engineSession{},
		signedIn:         map[*engineSession]bool{},
		placed:           map[*engineSession]bool{},
		browsers:         map[*browserSession]bool{},
		conns:            map[string]*conn{},
		ops:              map[string]*op{},
		pending:          map[string][]revoked{},
		live:             map[*peer]bool{},
		tabs:             newTabs(),
	}
}

func (h *Hub) Mount(r Router) {
	r.HandleEngine("GET /v1/engine/control", h.engineControl)
	r.HandleEngine("POST /v1/machines/{machine_id}/leave/challenge", h.startLeave)
	r.HandleEngine("POST /v1/machines/{machine_id}/leave", h.leaveMachine)
	r.HandleCookie("GET /v1/signaling", h.signaling(r.OriginAllowed))
	r.HandleCookie("POST /v1/connections", h.createConnection)
	r.HandleCookie("POST /v1/operations", h.createOperation)
	r.HandleCookie("POST /v1/secrets", h.createSecret)
	r.HandleCookie("POST /v1/locks", h.createLock)
	r.HandleCookie("GET /v1/machines", h.listMachines)
	r.HandleCookie("GET /v1/machines/{machine_id}/resources", h.listResources)
	r.HandleCookie("POST /v1/machines/{machine_id}/revoke", h.revokeMachine)
	r.HandleCookie("POST /v1/machines/{machine_id}/rename", h.renameMachine)
	r.HandleCookie("POST /v1/machines/{machine_id}/copy-seen", h.copySeen)
	r.HandleCookie("POST /v1/machines/{machine_id}/grants/{grant_id}/revoke", h.revokeMachineGrant)
	if h.relay.Enabled() {
		r.HandleEngine("POST /v1/relay/report", h.relay.Report)
		r.HandleCookie("GET /v1/relay/usage", h.relay.Usage)
	}
	// With sharing off none of its routes exists, so each answers the uniform not_found.
	if h.sharing() {
		h.mountSharing(r)
	}
	if h.ownTabs() {
		h.mountTabs(r)
	}
}

func (h *Hub) sharing() bool { return h.cfg != nil && h.cfg.Sharing.Enabled }

// Gates the routes, never the control version.
func (h *Hub) appSharing() bool { return h.cfg.AppSharing() }

func ulidNow() string { return token.ULID(time.Now()) }

func env() wire.Envelope { return wire.Envelope{ID: ulidNow()} }

func (h *Hub) audit(ctx context.Context, e audit.Event) {
	if err := h.db.RecordAt(ctx, h.now(), e); err != nil {
		slog.Error("cp: audit", "err", err)
	}
}

func (h *Hub) Run(ctx context.Context) {
	t := time.NewTicker(h.t.LeaseExtend)
	defer t.Stop()
	sweep := time.NewTicker(sweepEvery(h.t))
	defer sweep.Stop()
	var shares <-chan time.Time
	if h.sharing() {
		st := time.NewTicker(h.t.ShareSweep)
		defer st.Stop()
		shares = st.C
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			h.leaseRound(ctx)
			if err := h.db.DropOldMachineRevocations(ctx, h.now()); err != nil && ctx.Err() == nil {
				slog.Error("cp: access of machines: old revocations", "err", err)
			}
		case <-sweep.C:
			h.sweep()
		case <-shares:
			h.sweepShares(ctx)
		}
	}
}

func sweepEvery(t Timing) time.Duration {
	return min(time.Second, t.Handshake/4, t.Lease/4)
}

// false once Close has run, and the caller must then end p itself. Every enter is paired with a leave.
func (h *Hub) enter(p *peer) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.enterLocked(p)
}

func (h *Hub) enterLocked(p *peer) bool {
	if h.closing {
		return false
	}
	h.live[p] = true
	h.serving.Add(1)
	return true
}

func (h *Hub) leave(p *peer) {
	h.mu.Lock()
	delete(h.live, p)
	h.mu.Unlock()
	h.serving.Done()
}

const closeGrace = 5 * time.Second

// Returns once every handler has returned, so the caller may close the database: a handler writes
// presence and audit records on its way out.
func (h *Hub) Close() {
	h.mu.Lock()
	h.closing = true
	peers := make([]*peer, 0, len(h.live))
	for p := range h.live {
		peers = append(peers, p)
	}
	h.mu.Unlock()
	for _, p := range peers {
		p.close(wire.CloseReauth, "control plane restarting")
	}
	done := make(chan struct{})
	go func() { h.serving.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(closeGrace):
		slog.Warn("cp: shutdown left socket handlers running", "sockets", len(peers))
	}
}

// A lapsed lease means the host has ended the connection: its browser is told now, and only now.
func (h *Hub) sweep() {
	now := time.Now()
	h.mu.Lock()
	var lapsed []*conn
	for cid, c := range h.conns {
		switch {
		case !c.holder.opened() && now.Sub(c.created) > h.t.Handshake:
			delete(h.conns, cid)
		case c.holder.opened() && now.Sub(c.extended) > h.t.Lease:
			delete(h.conns, cid)
			if c.holder.to() != nil {
				lapsed = append(lapsed, c)
			}
		}
	}
	for m, rs := range h.pending {
		kept := rs[:0]
		for _, r := range rs {
			if now.Sub(r.at) <= h.t.Lease {
				kept = append(kept, r)
			}
		}
		if len(kept) == 0 {
			delete(h.pending, m)
		} else {
			h.pending[m] = kept
		}
	}
	h.restartsConn.Retain(func(cid string) bool { return h.conns[cid] != nil })
	h.mu.Unlock()
	h.restartsMachine.Sweep(now)
	h.tabs.prune(h.now())
	for _, c := range lapsed {
		tell := c.holder.to()
		if c.established {
			tell(&wire.ConnectionClosed{Envelope: env(), CID: c.cid, Reason: "lease"})
		} else {
			tell(&wire.BrowserConnectionError{Envelope: env(), CID: c.cid, Code: "rejected"})
		}
	}
}

func (h *Hub) leaseRound(ctx context.Context) {
	h.endRemoved(ctx)
	h.extendLeases(ctx, "")
}

// An admin's removal is another process's write to the database: nothing else tells the hub of it.
func (h *Hub) endRemoved(ctx context.Context) {
	h.mu.Lock()
	machines := map[string]bool{}
	for a := range h.signedIn {
		machines[a.machineID] = true
	}
	h.mu.Unlock()
	for id := range machines {
		if m, err := h.db.MachineByID(ctx, id); err == nil && m.Status != "active" {
			h.MachineChanged(ctx, id)
		}
	}
}

// A machine without a routable session gets nothing now; attach extends its connections.
func (h *Hub) extendLeases(ctx context.Context, machineID string) {
	type held struct {
		c    *conn
		gone bool
	}
	h.mu.Lock()
	var live []held
	for _, c := range h.conns {
		if c.holder.opened() && (machineID == "" || c.machineID == machineID || c.holder.askedBy(machineID)) {
			live = append(live, held{c, !c.holder.live()})
		}
	}
	h.mu.Unlock()
	for _, x := range live {
		c := x.c
		// Looked up once, so the check and the extension use the same session: one that attaches
		// meanwhile is never sent an extension it was not checked for.
		a := h.engine(c.machineID)
		if x.gone {
			// No extension: the host ends it at its lease end unless a restart takes it back.
			// Still checked, since every revocation finds it.
			if !c.holder.allowed(ctx, h, c, a) {
				h.endUnallowed(ctx, c, a)
			}
			continue
		}
		if !c.holder.allowed(ctx, h, c, a) {
			h.endUnallowed(ctx, c, a)
			continue
		}
		if f := h.leaseChecked.Load(); f != nil {
			(*f)()
		}
		// Decided again under the lock browserGone and a probe make an orphan under: the checks above
		// read the database unlocked. enqueue, not send: closing a slow engine writes to its socket, never under h.mu.
		var slow bool
		h.mu.Lock()
		if a != nil && h.conns[c.cid] == c && c.holder.live() {
			var ok bool
			if ok, slow = a.p.enqueue(&wire.LeaseExtend{Envelope: env(), CID: c.cid}); ok {
				c.extended = time.Now()
			}
		}
		h.mu.Unlock()
		if slow {
			a.p.hangUp(wire.CloseReauth, "too slow")
		}
	}
}

// A re-key is in the database before its teardown runs: a round between the two ends the connection as
// that would.
func (h *Hub) endUnallowed(ctx context.Context, c *conn, a *engineSession) {
	if c.holder.rekeyed(ctx, h, c, a) {
		h.endRekeyed([]*conn{c})
		return
	}
	h.revokeConns(ctx, []*conn{c}, "revoked")
}

func (h *Hub) engine(machineID string) *engineSession {
	h.mu.Lock()
	defer h.mu.Unlock()
	a := h.engines[machineID]
	if a == nil || !a.routable() {
		return nil
	}
	return a
}

func (h *Hub) forget(cid string) *conn {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	delete(h.conns, cid)
	return c
}

func (h *Hub) take(n *int, limit int) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if *n >= limit {
		return false
	}
	*n++
	return true
}

// Nothing here blocks on a socket.
func (h *Hub) revokeConns(_ context.Context, cs []*conn, reason string) {
	for _, c := range cs {
		h.forget(c.cid)
		if tell := c.holder.to(); tell != nil {
			tell(&wire.ConnectionClosed{Envelope: env(), CID: c.cid, Reason: reason})
		}
	}
	h.revokeAtMachines(cs)
}

// Nobody's access ended: the socket's close has the window connect again, and "revoked" would stop it.
func (h *Hub) endRekeyed(cs []*conn) {
	for _, c := range cs {
		h.forget(c.cid)
	}
	h.revokeAtMachines(cs)
}

func (h *Hub) revokeAtMachines(cs []*conn) {
	byMachine := map[string][]string{}
	for _, c := range cs {
		byMachine[c.machineID] = append(byMachine[c.machineID], c.jti)
	}
	for m, ids := range byMachine {
		h.revokePermits(m, ids)
	}
}

// Without a routable session the IDs wait for the next one; a lease is the backstop.
func (h *Hub) revokePermits(machineID string, ids []string) {
	if len(ids) == 0 {
		return
	}
	// Under the lock attach holds while it takes the pending IDs: either they are queued before
	// it takes them, or the session is routable and they are sent to it.
	h.mu.Lock()
	a := h.engines[machineID]
	if a == nil || !a.routable() {
		h.queueRevoked(machineID, ids)
		h.mu.Unlock()
		return
	}
	h.mu.Unlock()
	for len(ids) > 0 {
		n := min(len(ids), 1000)
		if !a.p.send(&wire.PolicyRevoke{Envelope: env(), Epoch: a.epoch(), PermitIDs: ids[:n]}) {
			h.mu.Lock()
			h.queueRevoked(machineID, ids) // the session is closing: the next one gets them
			h.mu.Unlock()
			return
		}
		ids = ids[n:]
	}
}

// h.mu is held.
func (h *Hub) queueRevoked(machineID string, ids []string) {
	now := time.Now()
	for _, id := range ids {
		h.pending[machineID] = append(h.pending[machineID], revoked{jti: id, at: now})
	}
}

// It never blocks on a socket.
func (h *Hub) SessionRevoked(ctx context.Context, s store.Session) {
	h.mu.Lock()
	var cs []*conn
	for _, c := range h.conns {
		if c.holder.ofSession(s.SID) {
			cs = append(cs, c)
		}
	}
	opIDs := map[string][]string{}
	for k, o := range h.ops {
		if o.sid == s.SID {
			opIDs[o.machineID] = append(opIDs[o.machineID], o.jti)
			delete(h.ops, k)
		}
	}
	var socks []*browserSession
	for b := range h.browsers {
		if b.p0.Session.SID == s.SID {
			socks = append(socks, b)
		}
	}
	h.mu.Unlock()
	// Its tab sessions ended in the same transaction: their connections and sockets are among the session's own.
	h.dropSessionTokens(s.SID)
	h.revokeConns(ctx, cs, "revoked")
	for m, ids := range opIDs {
		h.revokePermits(m, ids)
	}
	for _, b := range socks {
		b.p.hangUp(wire.SignalingSessionEnded, "session ended")
	}
}

// TabsEnded closes what tab sessions that ended in the store still hold open.
func (h *Hub) TabsEnded(ts []store.TabSession) { h.tabsEnded(ts) }

// MachineChanged runs to its end though the request that changed the machine is gone.
func (h *Hub) MachineChanged(ctx context.Context, machineID string) {
	ctx = context.WithoutCancel(ctx)
	m, err := h.db.MachineByID(ctx, machineID)
	if err != nil {
		slog.Warn("cp: a changed machine signs in again", "err", err)
	}
	h.mu.Lock()
	var sessions []*engineSession
	for a := range h.signedIn {
		if a.machineID == machineID {
			sessions = append(sessions, a)
		}
	}
	var cs []*conn
	for _, c := range h.conns {
		if c.machineID == machineID {
			cs = append(cs, c)
			delete(h.conns, c.cid)
		}
	}
	h.mu.Unlock()
	// Before anyone is told. None is online once this returns.
	for _, a := range sessions {
		switch {
		case err != nil:
			a.p.hangUp(wire.CloseReauth, "machine not read")
		case m.Status != "active":
			a.p.hangUp(wire.CloseRevoked, "machine revoked")
		case m.KeyVersion != a.keyVersion:
			a.p.hangUp(wire.CloseReauth, "machine key replaced")
		default:
			a.setEpoch(m.PolicyEpoch)
			a.p.send(&wire.PolicyRevoke{Envelope: env(), Epoch: m.PolicyEpoch, PermitIDs: []string{}})
		}
	}
	for _, c := range cs {
		if tell := c.holder.to(); tell != nil {
			tell(&wire.ConnectionClosed{Envelope: env(), CID: c.cid, Reason: "revoked"})
		}
	}
	if err != nil || m.Status != "active" {
		h.endAskedBy(ctx, machineID)
	}
	if err == nil && m.Status != "active" {
		h.endTabs(h.db.EndTabsOfMachine(ctx, machineID, h.now()))
	}
	// Last: each of the account's machines has its list read from the database, and no end waits for that.
	if err == nil {
		h.networkChanged(ctx, m.TenantID)
	}
}

func (h *Hub) Online(machineID string) bool { return h.engine(machineID) != nil }

type Counts struct {
	Engines     int
	Browsers    int
	Connections int
	RelayOnly   int
	Operations  int
}

func (h *Hub) Counts() Counts {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := Counts{Browsers: len(h.browsers), Connections: len(h.conns), Operations: len(h.ops)}
	for _, a := range h.engines {
		if a.routable() {
			c.Engines++
		}
	}
	for _, cn := range h.conns {
		if cn.transport == "relay" {
			c.RelayOnly++
		}
	}
	return c
}

func (h *Hub) OnlineMachines() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]string, 0, len(h.engines))
	for id, a := range h.engines {
		if a.routable() {
			out = append(out, id)
		}
	}
	sort.Strings(out)
	return out
}

func (h *Hub) MachineConnections(machineID string) (conns, relayOnly int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, cn := range h.conns {
		if cn.machineID == machineID {
			conns++
			if cn.transport == "relay" {
				relayOnly++
			}
		}
	}
	return conns, relayOnly
}
