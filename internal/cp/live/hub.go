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

// Package live is the control plane's live side: the engine control channel
// (ADR-0002 §7, ADR-0004 §9), the browser signaling channel and the HTTP
// calls that feed them (ADR-0002 §9), lease extension and revocation
// (§10). Every message is a wire-contract message (internal/protocol/wire),
// decoded strictly and encoded through wire.Encode.
//
// The hub holds only in-memory routing state: which machine's engine is
// connected, which signaling socket opened which connection (cid), which
// session asked for which operation. A restart loses it, which ends every
// connection within its lease (300 s) and nothing else.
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

// Timing is every duration the live side uses. DefaultTiming has the ADRs'
// numbers; tests shorten them.
type Timing struct {
	Challenge     time.Duration // an auth.challenge is valid this long (§7.1: 30 s)
	AckDeadline   time.Duration // continuity.ack must arrive within (§7.1: 10 s)
	Hello         time.Duration // hello must follow the ack within
	AuthTotal     time.Duration // the whole handshake, challenge to hello_ack, whatever pings arrive
	Handshake     time.Duration // an unopened cid's life (connection.request to answer: 30 s)
	Idle          time.Duration // a routable socket silent this long (no message, no ping) is closed
	SessionMax    time.Duration // control sessions end with 4000 after (§7.1: 24 h)
	DuplicatePing time.Duration // the superseded session must answer a ping within (§7.2: 5 s)
	LeaseExtend   time.Duration // lease.extend period (§10: 120 s)
	Lease         time.Duration // a connection not extended this long has ended on its host (§10: 300 s)
	// ShareGrant is how long a confirm waits for the engine's result of
	// share.grant (ADR-0010 §5.2); 0 means 15 s.
	ShareGrant time.Duration
	// ShareSweep is the sharing sweep's period (expiry, disabled
	// accounts, removed machines); 0 means 5 s.
	ShareSweep time.Duration
	// GuestOpenGrace is how long a guest connection created and not yet
	// opened counts toward the owner's guest-connections limit; 0 means
	// 10 s.
	GuestOpenGrace time.Duration
	// ConfirmHold is how long after a confirm that got no result, or
	// whose activation failed for no refusal, its grant is left alone by
	// reconciliation, so that the owner's retry (a renewal of the same
	// grant on the engine) can still activate it; 0 means 2 minutes.
	ConfirmHold time.Duration
	// RestartProbe is how long a socket probed by a restart has to answer
	// (ADR-0017 §2); 0 means RestartProbe.
	RestartProbe time.Duration
}

// DefaultTiming is the ADRs' timing.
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
}

// Limits (this implementation's numbers; the ADRs name only the ICE cap
// and the reconnect cap).
const (
	MaxICEPerCID = 100 // ADR-0003 §5, catalogue; counted again from each restart
	// MaxSDPPerCID: one offer (the host's) and one answer (the browser's)
	// per connection, and per ICE restart round (ADR-0017).
	MaxSDPPerCID = 1
	// RestartEvery is the least time between two restarts of a connection,
	// and RestartInFlight how long one counts as in flight without its
	// connection.established (ADR-0017 §4, R9): no second one meanwhile.
	RestartEvery    = 5 * time.Second
	RestartInFlight = 10 * time.Second
	// RestartsPerConn bounds one connection's restarts per
	// ReconnectWindow: each mints servers, and a restart passes none of
	// the limits a new connection does (ADR-0017 §4, R9).
	RestartsPerConn = 6
	// RestartProbe is how long a socket that still holds a connection a
	// restart asks for has to answer a ping (ADR-0017 §2, R4); Timing's
	// RestartProbe overrides it.
	RestartProbe = 2 * time.Second
	// RestartProbeCooldown: a socket that answered a restart's probe is
	// not probed again for this long; restarts that would probe it are
	// refused at once (ADR-0017 §2). Repeated probes would keep its
	// connections' extension suspended, and fish for a late pong.
	RestartProbeCooldown = 10 * time.Second
	// DisconnectedEvery: at most one connection.disconnected relayed per
	// connection in this long (R9).
	DisconnectedEvery = 5 * time.Second
	// ConnectsPerResource is the control plane's ceiling on permits per
	// user and resource per ReconnectWindow. The reconnect cap of N-30 (3
	// automatic reconnects per resource per 5 min) is the dashboard's, which
	// alone can tell an automatic reconnect from a reload or a click; this
	// ceiling only stops a script looping on POST /v1/connections, and
	// leaves room for a user who reloads the page a few times
	// (review control-live 1, L31).
	ConnectsPerResource   = 12
	ReconnectWindow       = 5 * time.Minute
	connectsPerUserPerMin = 30
	connectsPerMachine    = 60 // per minute
	opsPerUserPerMin      = 60
	AuthsPerNetPerMin     = 30  // control-channel handshakes per IPv4 address or IPv6 /64
	AuthsPerWidePerMin    = 120 // ... and per IPv4 /24 or IPv6 /48
	MaxHandshakes         = 256 // control sockets not yet at hello_ack, in all
	MessagesPerMinute     = 1200
	SocketsPerSession     = 8
	// OpsPerSession caps the operation routes one session holds. A route
	// lasts until its final result (N3), and some never get one: a result
	// the engine produced with no control session up, or a resend answered
	// "running" while the first request still runs. Past the cap a route
	// goes (capOps); a page that still waits on it resends and is
	// answered from the engine's operation log (ADR-0004 §3.4).
	OpsPerSession = 32
)

// Router is where the hub registers its routes (server.Core implements it).
type Router interface {
	HandleCookie(pattern string, h func(http.ResponseWriter, *http.Request, auth.Principal))
	HandleEngine(pattern string, h http.HandlerFunc)
	OriginAllowed(r *http.Request) bool
}

// Options are New's inputs.
type Options struct {
	Config *config.Config
	DB     *store.DB
	Authz  authz.Authorizer
	Signer signing.Service
	TURN   *turn.Minter
	Relay  *relay.Ledger    // the relay allowance; nil = unlimited
	Now    func() time.Time // wall clock for the database; nil = time.Now
	Timing *Timing          // nil = DefaultTiming
	// Sharing's inputs (ADR-0010), used only with config sharing.enabled:
	// the owners' limits, the report intake, the re-authentication rule
	// (auth.Service.StepUpFresh; nil refuses every step-up), and the
	// principal of an owner's live session, under which an email
	// invitation's acceptance gives access (auth.Service.SessionPrincipal,
	// ADR-0010 §18; nil: the owner always confirms).
	Entitlements     *entitlements.Lookup
	Reports          *reports.Intake
	StepUpFresh      func(store.Session) bool
	SessionPrincipal func(ctx context.Context, sid, user string) (auth.Principal, error)
}

// Hub is the live side.
type Hub struct {
	cfg    *config.Config
	db     *store.DB
	az     authz.Authorizer
	signer signing.Service
	turn   *turn.Minter
	relay  *relay.Ledger
	now    func() time.Time
	t      Timing
	// Sharing (ADR-0010; shares.go).
	ents        *entitlements.Lookup
	reports     *reports.Intake
	stepUpFresh func(store.Session) bool
	sessionAs   func(ctx context.Context, sid, user string) (auth.Principal, error)
	inviteFails *ratelimit.Window // failed invitation attempts, per user

	connectsUser     *ratelimit.Window
	connectsMachine  *ratelimit.Window
	connectsResource *ratelimit.Window
	restartsConn     *ratelimit.Window // per cid (ADR-0017 R9)
	opsUser          *ratelimit.Window
	authsNet         *ratelimit.Window
	authsWide        *ratelimit.Window
	handshakes       atomic.Int32
	acks             atomic.Uint64 // hello_acks sent: orders engine sessions (engineSession.seq)

	mu       sync.Mutex
	engines  map[string]*engineSession // machine ID → its routable session
	browsers map[*browserSession]bool
	conns    map[string]*conn     // cid
	ops      map[string]*op       // machine ID + "/" + request id
	opSeq    uint64               // orders ops, oldest first
	pending  map[string][]revoked // machine ID → revocations its engine has not been sent
	live     map[*peer]bool       // every socket a handler is serving, authenticated or not
	closing  bool                 // Close has run: no new socket is served
	// confirming holds the shares whose share.grant is in flight, until
	// the time given: reconciliation neither revokes their grant nor marks
	// them lost meanwhile (ADR-0010 §6.4). The share sweep ends a hold
	// past its time (endedHolds).
	confirming map[string]confirmHold
	// granting is the shares a confirm is in flight for (beginConfirm).
	granting map[string]bool
	// heldSeen counts, per share, the fresh snapshots that reported its
	// grant held (repinShare: an engine that held it again after the repin
	// was sent has the last word); heldMu guards it, held only briefly.
	// heldLocks order one share's record of held by reconciliation with
	// its repin's clear (heldLock), across their database writes: striped
	// by share ID, so that a write holds up only the shares of its stripe.
	heldMu    sync.Mutex
	heldSeen  map[string]uint64
	heldLocks [64]sync.Mutex
	// presence is each online machine's attached_by, as its engine last
	// reported it (version 2 sessions only).
	presence map[string][]wire.Attachment
	// beforeOpSend, if set (tests), runs just before an operation.request
	// is queued for the engine.
	beforeOpSend atomic.Pointer[func(*engineSession)]
	// afterUpgrade, if set (tests), runs once a signaling socket is
	// upgraded, before its handler serves it.
	afterUpgrade atomic.Pointer[func()]
	// beforeAttach, if set (tests), runs in an engine handshake after its
	// hello_ack is queued and before the session is attached.
	beforeAttach atomic.Pointer[func()]
	// beforeConfirm, if set (tests), runs in a confirm after the share was
	// read and checked and before the confirm is marked in flight, where
	// another confirm could run to its end.
	beforeConfirm atomic.Pointer[func(shareID string)]
	// beforeEnd, if set (tests), runs in the owner's end of a share after
	// the share was read and before the store ends it, where a confirm
	// could activate it.
	beforeEnd atomic.Pointer[func(shareID string)]
	// beforeActivate, if set (tests), runs in a confirm after the engine
	// granted and before the share is activated; the context it returns
	// stands for the request's from there on.
	beforeActivate atomic.Pointer[func(ctx context.Context, shareID string) context.Context]
	// guestMinted, if set (tests), runs in a guest connection's creation
	// after its permit is minted and before the connection is recorded,
	// where a revocation of the share could land.
	guestMinted atomic.Pointer[func()]
	// beforeReplace, if set (tests), runs before a request's replaces is
	// decided (api.go, replace), with the cid it names.
	beforeReplace atomic.Pointer[func(cid string)]
	// ownerMinted, if set (tests), is guestMinted for an owner's
	// connection; beforeTabRegister runs in a tab socket's handler after
	// its tab.auth was checked and before the socket is registered, where
	// an end or a re-key of its tab session could land; frameQueried runs
	// at each of TabFrameHost's database lookups.
	ownerMinted       atomic.Pointer[func()]
	beforeTabRegister atomic.Pointer[func()]
	// leaseChecked, if set (tests), runs in extendLeases between a
	// connection's lease check and its extension's send.
	leaseChecked atomic.Pointer[func()]
	// restartProbed, if set (tests), runs in restart after a probe of a
	// holder was decided, with whether this restart ran it.
	restartProbed atomic.Pointer[func(start bool)]
	// restartChecked, if set (tests), runs in restart after its checks and
	// the servers' minting, before the take-back.
	restartChecked atomic.Pointer[func()]
	frameQueried   atomic.Pointer[func()]
	serving        sync.WaitGroup // the handlers of live, and what they started
	// Own tabs (ADR-0014; tabs.go): codes, nonces and read tokens, and the
	// t hosts' API (nil with own tabs off).
	tabs   *tabs
	tabMux *http.ServeMux
}

// conn is one connection's routing record (ADR-0002 §9). It outlives the
// engine's control session: the host keeps its connections across control
// reconnects, so the record stays until the connection ends or its lease
// lapses (review control-live 1, S1). An established one also outlives its
// socket, as an orphan, which a restart may take back (ADR-0017); one in
// its handshake goes with its socket.
//
// browser, orphan, ice, the counts and the restart's fields change under
// h.mu (a restart re-homes the record), so they are read under it too.
type conn struct {
	cid, jti, machineID, userID, sid string
	permit                           string
	// A guest connection's share and the share's owner (ADR-0010 §6.4), ""
	// on the owner's own connections; the resource it connects to, on
	// every connection (a replaces names one: api.go, replace).
	shareID, ownerID, resource string
	// engine is the engine session a guest connection's permit was minted
	// for: open sends it to no other (guestRoutable).
	engine *engineSession
	// guestLimit is the owner's GuestConnections limit at mint (open
	// checks it again).
	guestLimit int64
	// A tab's connection (ADR-0014 §5.2): its tab session and the key that
	// made it; "" for the dashboard's. Only that tab session's sockets
	// under that key open it, and a re-key or the tab session's end ends it.
	tabID, jkt            string
	transport             string
	ice                   []wire.ICEServer
	browser               *browserSession // nil until connection.open
	created               time.Time
	extended              time.Time // connection.request or the last lease.extend sent
	established           bool
	engineICE, browserICE int
	offers, answers       int
	// orphan: its socket closed (browserGone). It is not extended and
	// nothing is relayed to it; every revocation still finds it, and a
	// restart may take it back (ADR-0017 §2, R10).
	orphan bool
	// restarting: a restart was accepted at restartAt and its
	// connection.established has not come yet (R9). restartAt stays: it
	// spaces restarts. replaceUntil is the end of the window in which
	// replaces may end it although it is established (api.go, replace):
	// opened by an accepted restart, closed when the restart completes or
	// is refused, and never longer than RestartInFlight + RestartEvery.
	restarting   bool
	restartAt    time.Time
	replaceUntil time.Time
	disconnected time.Time // the last connection.disconnected relayed
}

// revoked is a permit ID the machine's engine must still be told about.
type revoked struct {
	jti string
	at  time.Time
}

// op is one relayed operation's routing record, kept until a result for
// its key is final, its session ends, or capOps drops it.
type op struct {
	requestID, machineID, key, jti, sid string
	seq                                 uint64
	// sealed: the request was an app.discover, whose final result may
	// carry a sealed answer to relay (ADR-0004 §4.4); any other op's
	// result is relayed without one.
	sealed bool
	// wait, when set, takes the op's final result instead of the
	// session's sockets: an operation the control plane sent itself
	// (share.grant, grantShare). Buffered, one result.
	wait chan *wire.OperationResult
}

func (o *op) routeKey() string { return o.machineID + "/" + o.requestID }

// New returns a hub.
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
	if t.GuestOpenGrace <= 0 {
		t.GuestOpenGrace = DefaultTiming.GuestOpenGrace
	}
	return &Hub{
		cfg: o.Config, db: o.DB, az: o.Authz, signer: o.Signer, turn: o.TURN, relay: o.Relay, now: now, t: t,
		ents: o.Entitlements, reports: o.Reports, stepUpFresh: o.StepUpFresh, sessionAs: o.SessionPrincipal,
		inviteFails:      ratelimit.New(InvitationFailures, InvitationFailureWindow),
		confirming:       map[string]confirmHold{},
		heldSeen:         map[string]uint64{},
		granting:         map[string]bool{},
		presence:         map[string][]wire.Attachment{},
		connectsUser:     ratelimit.New(connectsPerUserPerMin, time.Minute),
		connectsMachine:  ratelimit.New(connectsPerMachine, time.Minute),
		connectsResource: ratelimit.New(ConnectsPerResource, ReconnectWindow),
		restartsConn:     ratelimit.New(RestartsPerConn, ReconnectWindow),
		opsUser:          ratelimit.New(opsPerUserPerMin, time.Minute),
		authsNet:         ratelimit.New(AuthsPerNetPerMin, time.Minute),
		authsWide:        ratelimit.New(AuthsPerWidePerMin, time.Minute),
		engines:          map[string]*engineSession{},
		browsers:         map[*browserSession]bool{},
		conns:            map[string]*conn{},
		ops:              map[string]*op{},
		pending:          map[string][]revoked{},
		live:             map[*peer]bool{},
		tabs:             newTabs(),
	}
}

// Mount registers the live routes.
func (h *Hub) Mount(r Router) {
	r.HandleEngine("GET /v1/engine/control", h.engineControl)
	r.HandleCookie("GET /v1/signaling", h.signaling(r.OriginAllowed))
	r.HandleCookie("POST /v1/connections", h.createConnection)
	r.HandleCookie("POST /v1/operations", h.createOperation)
	r.HandleCookie("GET /v1/machines", h.listMachines)
	r.HandleCookie("GET /v1/machines/{machine_id}/resources", h.listResources)
	r.HandleCookie("POST /v1/machines/{machine_id}/revoke", h.revokeMachine)
	r.HandleCookie("POST /v1/machines/{machine_id}/rename", h.renameMachine)
	// The relay allowance (ADR-0006 Appendix C): the meter's reports, and
	// the user's usage. Without an allowance neither exists (not_found).
	if h.relay.Enabled() {
		r.HandleEngine("POST /v1/relay/report", h.relay.Report)
		r.HandleCookie("GET /v1/relay/usage", h.relay.Usage)
	}
	// Sharing (ADR-0010): with it off none of its routes exists, so each
	// answers as any unknown /v1/ path does (the uniform not_found).
	if h.sharing() {
		h.mountSharing(r)
	}
	// Own tabs (ADR-0014 §11): off, or on a deployment whose frames are
	// same-site with the dashboard, none of their routes exists.
	if h.ownTabs() {
		h.mountTabs(r)
	}
}

// sharing reports whether sharing between users is on (config
// sharing.enabled).
func (h *Hub) sharing() bool { return h.cfg != nil && h.cfg.Sharing.Enabled }

// appSharing reports whether apps can be shared on this deployment
// (ADR-0013 §7.1; config.Config.AppSharing, the site check's seam). It
// gates the routes, never the control version.
func (h *Hub) appSharing() bool { return h.cfg.AppSharing() }

func ulidNow() string { return token.ULID(time.Now()) }

func env() wire.Envelope { return wire.Envelope{ID: ulidNow()} }

func (h *Hub) audit(ctx context.Context, e audit.Event) {
	if err := h.db.RecordAt(ctx, h.now(), e); err != nil {
		slog.Error("cp: audit", "err", err)
	}
}

// Run extends leases, ends what may no longer run, and forgets stale
// routing, until ctx ends.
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
			h.extendLeases(ctx, "")
		case <-sweep.C:
			h.sweep()
		case <-shares:
			h.sweepShares(ctx)
		}
	}
}

// sweepEvery is a second, or less when tests shorten the timing.
func sweepEvery(t Timing) time.Duration {
	return min(time.Second, t.Handshake/4, t.Lease/4)
}

// enter records p as a socket being served; false once Close has run, and
// the caller must then end p itself. Every enter is paired with a leave.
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

// closeGrace bounds how long Close waits for the handlers to return.
const closeGrace = 5 * time.Second

// Close ends every socket (on shutdown): engines get 4000 and reconnect.
// It serves no socket afterwards and returns once every handler has
// returned, so that the caller may close the database: a handler writes
// presence and audit records on its way out. A handler that has not
// returned within closeGrace is left behind rather than hang a shutdown.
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

// sweep forgets connections never opened within the handshake deadline,
// connections whose lease has lapsed (their host has ended them; the
// browser is told now, and only now), and revocations older than a lease,
// which no host can still need.
func (h *Hub) sweep() {
	now := time.Now()
	h.mu.Lock()
	var lapsed []*conn
	for cid, c := range h.conns {
		switch {
		case c.browser == nil && now.Sub(c.created) > h.t.Handshake:
			delete(h.conns, cid)
		case c.browser != nil && now.Sub(c.extended) > h.t.Lease:
			delete(h.conns, cid)
			if !c.orphan { // an orphan's socket is gone: nobody to tell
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
	// A restart budget outlives no connection (ADR-0017 R9).
	h.restartsConn.Retain(func(cid string) bool { return h.conns[cid] != nil })
	h.mu.Unlock()
	h.tabs.prune(h.now())
	for _, c := range lapsed {
		if c.established {
			c.browser.p.send(&wire.ConnectionClosed{Envelope: env(), CID: c.cid, Reason: "lease"})
		} else {
			c.browser.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: c.cid, Code: "rejected"})
		}
	}
}

// extendLeases sends lease.extend for every opened connection (of one
// machine, or of all with "") whose own user is still active and owns the
// machine, whose own session is live, and whose opening signaling socket
// is still connected (ADR-0002 §10). Anything else is revoked. A machine
// without a routable session gets nothing now; its connections are
// extended as soon as it has one again (attach).
func (h *Hub) extendLeases(ctx context.Context, machineID string) {
	type held struct {
		c    *conn
		gone bool // its socket closed or under a restart's probe: an orphan, or perhaps about to be one
	}
	h.mu.Lock()
	var live []held
	for _, c := range h.conns {
		if c.browser != nil && (machineID == "" || c.machineID == machineID) {
			live = append(live, held{c, c.orphan || c.browser.p.closed() || c.browser.probe != nil})
		}
	}
	h.mu.Unlock()
	for _, x := range live {
		c := x.c
		// One engine session, looked up once: the lease condition is checked
		// against it and the extension is sent to it, so that a session
		// that attaches meanwhile (one at a version the check would refuse)
		// is never sent an extension it was not checked for. No session, no
		// extension.
		a := h.engine(c.machineID)
		if x.gone {
			// The socket that held it is gone: no extension, so the host
			// ends the connection at its lease end (N-28) unless a restart
			// takes it back first (ADR-0017), which checks it again. It is
			// still checked here, and revoked as soon as it may no longer
			// run, as every revocation finds it (R10).
			if !h.stillAllowed(ctx, c, a) {
				h.revokeConns(ctx, []*conn{c}, "revoked")
			}
			continue
		}
		if !h.stillAllowed(ctx, c, a) {
			h.revokeConns(ctx, []*conn{c}, "revoked")
			continue
		}
		if f := h.leaseChecked.Load(); f != nil {
			(*f)()
		}
		// Decided again, and queued, under the lock browserGone and a probe
		// make an orphan under: a socket that closed or came under a probe
		// since the snapshot above (the checks read the database, unlocked)
		// has left an orphan, which is never extended (ADR-0017 R10), and
		// nothing ended meanwhile is either. enqueue, not send: closing a
		// slow engine writes to its socket, never under h.mu.
		var slow bool
		h.mu.Lock()
		if a != nil && h.conns[c.cid] == c && !c.orphan && !c.browser.p.closed() && c.browser.probe == nil {
			var ok bool
			if ok, slow = a.p.enqueue(&wire.LeaseExtend{Envelope: env(), CID: c.cid}); ok {
				c.extended = time.Now()
			}
		}
		h.mu.Unlock()
		if slow {
			a.p.close(wire.CloseReauth, "too slow")
		}
	}
}

// stillAllowed is ADR-0002 §10's lease condition: the connection's own
// session is live, its user active, its machine active and owned. For a
// guest connection (ADR-0010 §6.4) the machine's owner is the share's,
// and the share must still be active and unexpired, the owner active,
// sharing on, and a, the machine's engine session the extension would go
// to (if any), at version 2.
func (h *Hub) stillAllowed(ctx context.Context, c *conn, a *engineSession) bool {
	now := h.now()
	sess, err := h.db.LiveSessionBySID(ctx, c.sid, now)
	if err != nil || sess.UserID != c.userID {
		return false
	}
	u, err := h.db.UserByID(ctx, c.userID)
	if err != nil || !u.Active() {
		return false
	}
	m, err := h.db.MachineByID(ctx, c.machineID)
	if err != nil || m.Status != "active" {
		return false
	}
	owner := c.userID
	if c.shareID != "" {
		if !h.guestStillAllowed(ctx, c, sess, now, a) {
			return false
		}
		owner = c.ownerID
	}
	if !h.tabStillAllowed(ctx, c.tabID, c.jkt) {
		return false
	}
	role, err := h.db.Role(ctx, m.TenantID, owner)
	return err == nil && role == "owner"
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

// take counts one message against a per-connection cap and reports
// whether it is within it.
func (h *Hub) take(n *int, limit int) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if *n >= limit {
		return false
	}
	*n++
	return true
}

// revokeConns ends connections now: the host is told to revoke their
// permits (policy.revoke{permit_ids}) and each browser sees
// connection.closed. Nothing here blocks on a socket.
func (h *Hub) revokeConns(_ context.Context, cs []*conn, reason string) {
	byMachine := map[string][]string{}
	for _, c := range cs {
		h.forget(c.cid)
		byMachine[c.machineID] = append(byMachine[c.machineID], c.jti)
		if c.browser != nil {
			c.browser.p.send(&wire.ConnectionClosed{Envelope: env(), CID: c.cid, Reason: reason})
		}
	}
	for m, ids := range byMachine {
		h.revokePermits(m, ids)
	}
}

// revokePermits sends policy.revoke with the machine's current epoch. If
// the machine has no routable session (its engine is reconnecting), the IDs
// wait for the next one, which gets them right after hello_ack
// (review control-live 1, S5); a lease is the backstop.
func (h *Hub) revokePermits(machineID string, ids []string) {
	if len(ids) == 0 {
		return
	}
	// Decided under the lock that attach holds while it takes the pending
	// IDs: either they are queued before it takes them, or it has made the
	// session routable and they are sent to it.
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

// queueRevoked keeps IDs for the machine's next session; h.mu is held.
func (h *Hub) queueRevoked(machineID string, ids []string) {
	now := time.Now()
	for _, id := range ids {
		h.pending[machineID] = append(h.pending[machineID], revoked{jti: id, at: now})
	}
}

// SessionRevoked is auth's revocation listener (sign-out, expiry, a
// disabled user): the session's connections and operations are revoked on
// their hosts, and its signaling sockets are closed. It never blocks on a
// socket (review 2, I6).
func (h *Hub) SessionRevoked(ctx context.Context, s store.Session) {
	h.mu.Lock()
	var cs []*conn
	for _, c := range h.conns {
		if c.sid == s.SID {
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
	// The session's tab sessions ended in the same transaction (ADR-0014
	// §5.3): their connections and sockets are among the session's own;
	// their read tokens go too.
	h.dropSessionTokens(s.SID)
	h.revokeConns(ctx, cs, "revoked")
	for m, ids := range opIDs {
		h.revokePermits(m, ids)
	}
	for _, b := range socks {
		b.p.close(wire.SignalingSessionEnded, "session ended")
	}
}

// MachineChanged applies a change to a machine's record (re-enrollment
// with a new key, a raised epoch, revocation): a session holding a key the
// machine no longer has ends (4000; it will fail to authenticate), a
// revoked machine's ends with 4010, and otherwise the new epoch is pushed.
// Connections to the machine end either way.
func (h *Hub) MachineChanged(ctx context.Context, machineID string) {
	m, err := h.db.MachineByID(ctx, machineID)
	if err != nil {
		return
	}
	h.mu.Lock()
	a := h.engines[machineID]
	var cs []*conn
	for _, c := range h.conns {
		if c.machineID == machineID {
			cs = append(cs, c)
		}
	}
	h.mu.Unlock()
	for _, c := range cs {
		h.forget(c.cid)
		if c.browser != nil {
			c.browser.p.send(&wire.ConnectionClosed{Envelope: env(), CID: c.cid, Reason: "revoked"})
		}
	}
	if m.Status != "active" {
		// A removed machine's tab sessions end, gone (ADR-0014 §5.3).
		h.endTabs(h.db.EndTabsOfMachine(ctx, machineID, h.now()))
	}
	if a == nil {
		return
	}
	switch {
	case m.Status != "active":
		a.p.close(wire.CloseRevoked, "machine revoked")
	case m.KeyVersion != a.keyVersion:
		a.p.close(wire.CloseReauth, "machine key replaced")
	default:
		a.setEpoch(m.PolicyEpoch)
		a.p.send(&wire.PolicyRevoke{Envelope: env(), Epoch: m.PolicyEpoch, PermitIDs: []string{}})
	}
}

// Online reports whether a machine's engine has a routable session.
func (h *Hub) Online(machineID string) bool { return h.engine(machineID) != nil }

// Counts is the live side in numbers, for the admin dashboard (ADR-0012):
// what is connected now. It reads under the hub's lock and changes nothing.
type Counts struct {
	Engines     int // machines with a routable control session
	Browsers    int // signaling sockets
	Connections int // connection records (opened, not yet ended)
	RelayOnly   int // of those, the ones that asked for relay only
	Operations  int // relayed operations awaiting their result
}

// Counts returns the live counts now.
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

// OnlineMachines returns the ids of the machines online now, sorted.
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

// MachineConnections counts one machine's open connection records, and
// those that asked for relay only.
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
