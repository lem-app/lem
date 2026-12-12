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

// Package host is the transport and identity side of the long-lived
// engine (`lem engine run`): the authenticated control channel to the
// control plane (ADR-0002 §7, ADR-0004 §9), connection handling with the
// permit and peer-binding order of ADR-0002 §9, leases and revocation
// (§10), and the stream router that admits every stream against the
// connection's Grant (ADR-0004 §6.3) before the resource side sees it.
//
// The resource side is reached only through Resources.
package host

import (
	"context"
	"errors"
	"log"
	"math/rand/v2"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/display"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// ErrRevoked is returned by Run when the control plane closed the session
// with 4010: the machine was removed, and the engine stops retrying.
var ErrRevoked = errors.New("this machine was removed by its owner; to use it again, move the state directory aside and run lem enroll")

// Config is everything the engine needs. Dir, Key, Enrollment, Policy and
// Resources are required. Policy is the read side of the persisted policy
// state (ADR-0004 §6.2: the resource side's state.json, which Resources
// writes through HelloAck and PolicyRevoke).
type Config struct {
	Dir           *devstate.Dir
	Key           *devstate.DeviceKey
	Enrollment    *devstate.Enrollment
	Policy        protocol.PolicyState
	Resources     Resources
	EngineVersion string // printable ASCII, at most 64 bytes

	Clock     protocol.Clock   // monotonic: leases and CP time; nil = protocol.SystemClock()
	WallClock func() time.Time // engine_time only; nil = time.Now
	Logger    *log.Logger      // nil = log.Default()

	// BackoffMin and BackoffMax bound the reconnect delay: 1 s doubling to
	// 60 s, each wait ±20 % (ADR-0002 §7.1). Zero means those defaults.
	BackoffMin, BackoffMax time.Duration

	hooks hooks // test seams, set only by this package's tests
}

// pairRead stands in for a read of pion's selected candidate pair: it gets
// what pion returned and returns what the caller is to see.
type pairRead func(*webrtc.ICECandidatePair, error) (*webrtc.ICECandidatePair, error)

// hooks are test seams. Production leaves every one zero.
type hooks struct {
	disablePionFingerprintCheck bool                       // N-22: only the post-DTLS check may catch the mismatch
	afterSetRemote              func()                     // widen the window after SetRemoteDescription
	beforeCertCheck             func()                     // delay the post-DTLS check
	pingInterval                time.Duration              // websocket keepalive
	onDial                      func()                     // count control dials
	onNewPeerConnection         func()                     // count PeerConnections (N-15)
	onGathered                  func(*webrtc.ICECandidate) // every candidate pion gathered, before filtering (N-26)
	maxOperations               int                        // overrides maxOperations
	maxConns                    int                        // overrides maxConns
	beforeOffer                 func()                     // stall between SetLocalDescription and the offer
	bindOtherFingerprint        bool                       // bind the permit to a certificate the offer does not carry
	requireRelayPair            bool                       // demand a relayed pair whatever the transport
	restartRequireRelayPair     bool                       // demand a relayed pair after an ICE restart only (ADR-0017 R8)
	restartRemoteCert           func([]byte) []byte        // the peer certificate an ICE restart's re-check reads (R3)
	restartSelectedPair         pairRead                   // what R8's wait after a restart reads of pion's selected pair
	engineStreams               *session.Budget            // overrides the engine-wide app budget
	resourceBudget              func() *session.Budget     // overrides each resource's budget
	beforeOpPolicyCheck         func(protocol.Grant)       // runs just before the operation's policy re-read
	onBackoff                   func(time.Duration)        // the reconnect delay chosen, before jitter
	noViewFilter                bool                       // a view stream without layer 3 (S-06: each layer alone)
	beforeServe                 func()                     // between a session's handshake and its serving
	relayFallbackAfter          time.Duration              // overrides wire.RelayFallbackAfter
	retireGrace                 time.Duration              // overrides retireGrace
	afterOfferWrite             func()                     // between the offer's write and offerSent (S2-4)
	watchWoke                   func()                     // watch saw the lease end, before it closes

	// guestBudget overrides a guest budget of kind "engine", "app" or
	// "person"; noGuestBudgets gives guests none (the control removed).
	guestBudget    func(kind string) *session.Budget
	noGuestBudgets bool
}

// Engine is one running engine.
type Engine struct {
	cfg      Config
	log      *log.Logger
	verifier *protocol.PermitVerifier

	mu    sync.Mutex
	enr   devstate.Enrollment // current: continuity token and anchors rotate
	ctrl  *ctrl               // the authenticated control session, nil between sessions
	conns map[string]*hostConn
	// closedKept is the connection.closed reports made while no session
	// served, for the next one (sendClosed).
	closedKept []*wire.ConnectionClosed

	policyGen atomic.Uint64 // bumped on every persisted policy change
	opsCtx    context.Context
	opSlots   chan struct{}   // bounds operation goroutines
	streams   *session.Budget // every app connection's streams together (ADR-0004 §6.5)
	guests    *session.Budget // every guest app connection's streams together (ADR-0013 §6.4)

	resMu     sync.Mutex
	resources map[string]*resourceEntry // each connected resource's connections together
}

// maxOperations bounds operations in flight on the engine.
const maxOperations = 16

// New checks the configuration and builds the verifier.
func New(cfg Config) (*Engine, error) {
	if cfg.Dir == nil || cfg.Key == nil || cfg.Enrollment == nil || cfg.Policy == nil || cfg.Resources == nil {
		return nil, errors.New("host: Dir, Key, Enrollment, Policy and Resources are required")
	}
	if err := cfg.Enrollment.Validate(); err != nil {
		return nil, err
	}
	if revoked, err := cfg.Dir.Revoked(); err != nil {
		return nil, err
	} else if revoked {
		return nil, ErrRevoked
	}
	if cfg.Clock == nil {
		cfg.Clock = protocol.SystemClock()
	}
	if cfg.WallClock == nil {
		cfg.WallClock = time.Now
	}
	if cfg.Logger == nil {
		cfg.Logger = log.Default()
	}
	if cfg.BackoffMin <= 0 {
		cfg.BackoffMin = time.Second
	}
	if cfg.BackoffMax <= 0 {
		cfg.BackoffMax = 60 * time.Second
	}
	if cfg.hooks.pingInterval <= 0 {
		cfg.hooks.pingInterval = 30 * time.Second
	}
	if cfg.EngineVersion == "" {
		cfg.EngineVersion = "lem-dev"
	}
	e := cfg.Enrollment
	v, err := protocol.NewPermitVerifier(protocol.VerifierConfig{
		CPOrigin:   e.CPOrigin,
		MachineID:  e.MachineID,
		KeyVersion: e.KeyVersion,
		Owner:      e.Principal(),
		Policy:     cfg.Policy,
		Resources:  cfg.Resources.Exists,
		Named:      cfg.Resources.Named,
		Replay:     cfg.Resources.Replay,
		Shares:     sharesOf(cfg.Resources),
		Clock:      cfg.Clock,
	})
	if err != nil {
		return nil, err
	}
	if sh, ok := cfg.Resources.(Sharer); ok {
		// A change to the shares (a grant, a renewal, a revocation, a
		// resource that ended) re-checks every lease at once.
		sh.OnSharesChanged(v.PolicyChanged)
	}
	ops := maxOperations
	if cfg.hooks.maxOperations > 0 {
		ops = cfg.hooks.maxOperations
	}
	return &Engine{
		cfg:       cfg,
		log:       cfg.Logger,
		verifier:  v,
		enr:       *e,
		conns:     map[string]*hostConn{},
		streams:   engineBudget(cfg),
		guests:    guestBudget(cfg, "engine"),
		resources: map[string]*resourceEntry{},
		opSlots:   make(chan struct{}, ops),
	}, nil
}

// Run keeps a control session up until ctx ends or the machine is revoked.
// Established connections outlive a lost control session until their
// leases end (ADR-0002 §10); everything is closed when Run returns.
func (a *Engine) Run(ctx context.Context) error {
	a.opsCtx = ctx
	final, finalErr := devstate.ControlStopped, ""
	defer func() {
		a.closeAll(closeReason{wire: "failed", audit: protocol.ReasonLease})
		a.status(final, finalErr) // a revocation stays visible to lem status
	}()
	delay := a.cfg.BackoffMin
	for {
		a.status(devstate.ControlConnecting, "")
		res, err := a.runSession(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if res.revoked {
			a.logf("control: %v", ErrRevoked)
			a.closeAll(closeReason{wire: "revoked", audit: protocol.ReasonRevoked})
			// Durable, so that a supervisor's restart does not authenticate
			// into 4010 again: New refuses a revoked state directory.
			if err := a.cfg.Dir.MarkRevoked(); err != nil {
				a.logf("control: record the revocation: %v", err)
			}
			final, finalErr = devstate.ControlRevoked, ErrRevoked.Error()
			return ErrRevoked
		}
		msg := ""
		if err != nil {
			msg = display.Error(err)
			a.logf("control: %v", err)
		}
		a.status(devstate.ControlDisconnected, msg)
		// Only a healthy session resets the backoff (see healthySession):
		// reaching hello_ack is not enough, so a control plane that closes
		// right after it, or a clone and its original superseding each
		// other, back off as any failure does. A 4003 never resets it
		// (ADR-0004 §9), so a version mismatch settles at the maximum.
		if res.healthy {
			delay = a.cfg.BackoffMin
		}
		if h := a.cfg.hooks.onBackoff; h != nil {
			h(delay)
		}
		wait := jitter(delay)
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
		}
		delay = min(delay*2, a.cfg.BackoffMax)
	}
}

// CPNow is control-plane time (ADR-0002 §7.3), anchored at the last
// hello_ack; false before the first one. The resource side reads it for
// operation grants.
func (a *Engine) CPNow() (time.Time, bool) { return a.verifier.CPNow() }

// AppSharing reports whether the current control session negotiated
// sharing apps (version 4): the resource side admits an app's guest only
// then, as the verifier does.
func (a *Engine) AppSharing() bool { return a.verifier.AppSharing() }

// jitter is d ±20 %.
func jitter(d time.Duration) time.Duration {
	return time.Duration(float64(d) * (0.8 + 0.4*rand.Float64()))
}

// status writes status.json for `lem status`; failures are logged only.
func (a *Engine) status(control, lastErr string) {
	a.mu.Lock()
	n := len(a.conns)
	a.mu.Unlock()
	if err := a.cfg.Dir.SaveStatus(devstate.Status{
		PID: os.Getpid(), Control: control, Since: a.cfg.WallClock().UnixMilli(),
		LastError: display.Line(lastErr), Connections: n,
	}); err != nil {
		a.logf("status: %v", err)
	}
}

// send puts msg on the current control session, if there is one. A
// message for a session that ended is dropped: the CP has forgotten the
// connection or the request with that session.
func (a *Engine) send(msg any) {
	a.mu.Lock()
	c := a.ctrl
	a.mu.Unlock()
	if c == nil {
		return
	}
	if err := c.send(msg); err != nil {
		a.logf("control: send %T: %v", msg, err)
	}
}

// maxClosedKept bounds the connection.closed reports kept for the next
// control session.
const maxClosedKept = 256

// sendClosed reports that an established connection ended. The control
// plane keeps a machine's connections across its control sessions (it
// takes a report for any connection it assigned to the machine), so a
// report made while no session serves, or lost with a session that
// ended, is kept, up to maxClosedKept, and sent once the next one serves
// (serve). Without it the control plane kept the connection until its
// lease lapsed (review of #198, L2). A report it no longer needs, for a
// connection it forgot, it ignores.
func (a *Engine) sendClosed(m *wire.ConnectionClosed) {
	a.mu.Lock()
	c := a.ctrl
	if c == nil {
		a.keepClosedLocked(m)
		a.mu.Unlock()
		return
	}
	a.mu.Unlock()
	if err := c.send(m); err != nil {
		a.logf("control: send %T: %v", m, err)
		a.mu.Lock()
		a.keepClosedLocked(m)
		a.mu.Unlock()
	}
}

func (a *Engine) keepClosedLocked(m *wire.ConnectionClosed) {
	if len(a.closedKept) >= maxClosedKept {
		a.logf("control: connection.closed for %s not kept: %d already wait for a session", m.CID, maxClosedKept)
		return
	}
	a.closedKept = append(a.closedKept, m)
}

// sharesOf is the verifier's share list: the resource side's, if it has
// one (Sharer); none admits only the owner.
func sharesOf(r Resources) protocol.ShareStore {
	if sh, ok := r.(Sharer); ok {
		return sh
	}
	return nil
}

// logf is the engine's one way to log. Every string and error argument is
// sanitised (display.Args): errors and details can carry text from the
// control plane or a peer (close reasons, member names, permit header
// names, SDP fragments, resource IDs from a SYN).
func (a *Engine) logf(format string, args ...any) {
	_ = a.log.Output(2, display.Sprintf(format, args...))
}

// engineBudget is the engine-wide app budget, or the test's.
func engineBudget(cfg Config) *session.Budget {
	if b := cfg.hooks.engineStreams; b != nil {
		return b
	}
	return session.NewEngineBudget()
}

// guestBudget is a new guest budget of kind (ADR-0013 §6.4): "engine" all
// guests' app streams, "app" all guests' of one app, "person" one guest's
// of one app; or the test's.
func guestBudget(cfg Config, kind string) *session.Budget {
	if f := cfg.hooks.guestBudget; f != nil {
		if b := f(kind); b != nil {
			return b
		}
	}
	switch kind {
	case "engine":
		return session.NewGuestEngineBudget()
	case "app":
		return session.NewGuestAppBudget()
	default:
		return session.NewGuestPersonBudget()
	}
}

// guestBudgets is what a guest's connection to app id, as sub, counts
// against besides the owner's budgets (ADR-0013 §6.4): all guests, all
// guests of the app, and this guest on it; held, like resourceBudget's,
// until releaseResourceBudget of each returned key. Every one is admitted
// before a stream is (a busy reset otherwise), so the owner keeps the rest
// of the app's and the engine's budgets.
func (a *Engine) guestBudgets(id, sub string) ([]*session.Budget, []string) {
	if a.cfg.hooks.noGuestBudgets {
		return nil, nil
	}
	appKey, personKey := "guests\x00"+id, "guest\x00"+id+"\x00"+sub
	return []*session.Budget{a.guests, a.heldBudget(appKey, func() *session.Budget { return guestBudget(a.cfg, "app") }),
		a.heldBudget(personKey, func() *session.Budget { return guestBudget(a.cfg, "person") })}, []string{appKey, personKey}
}

// resourceEntry is a resource's budget and how many connections hold it.
type resourceEntry struct {
	budget *session.Budget
	conns  int
}

// resourceBudget is the budget every connection to resource id shares
// (ADR-0004 §6.5): a resource open in many tabs exhausts only itself. The
// caller holds it until releaseResourceBudget; the entry goes with the
// resource's last connection, so the map holds only resources connected
// now.
func (a *Engine) resourceBudget(id string) *session.Budget {
	return a.heldBudget(id, func() *session.Budget {
		if f := a.cfg.hooks.resourceBudget; f != nil {
			return f()
		}
		return session.NewResourceBudget()
	})
}

// heldBudget is the budget under key, made by mk for its first holder;
// held until releaseResourceBudget(key).
func (a *Engine) heldBudget(key string, mk func() *session.Budget) *session.Budget {
	a.resMu.Lock()
	defer a.resMu.Unlock()
	e, ok := a.resources[key]
	if !ok {
		e = &resourceEntry{budget: mk()}
		a.resources[key] = e
	}
	e.conns++
	return e.budget
}

// releaseResourceBudget gives back a connection's hold on id's budget.
func (a *Engine) releaseResourceBudget(id string) {
	a.resMu.Lock()
	defer a.resMu.Unlock()
	if e, ok := a.resources[id]; ok {
		if e.conns--; e.conns <= 0 {
			delete(a.resources, id)
		}
	}
}

// heldResourceBudgets is how many resources' budgets are held (tests).
func (a *Engine) heldResourceBudgets() int {
	a.resMu.Lock()
	defer a.resMu.Unlock()
	return len(a.resources)
}
