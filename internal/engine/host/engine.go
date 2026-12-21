// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

var ErrRevoked = errors.New("this machine was removed by its owner")

type Config struct {
	Dir           *devstate.Dir
	Key           *devstate.DeviceKey
	Enrollment    *devstate.Enrollment
	Policy        protocol.PolicyState
	Resources     Resources
	EngineVersion string

	Clock     protocol.Clock
	WallClock func() time.Time
	Logger    *log.Logger

	BackoffMin, BackoffMax time.Duration

	hooks hooks
}

type pairRead func(*webrtc.ICECandidatePair, error) (*webrtc.ICECandidatePair, error)

type hooks struct {
	disablePionFingerprintCheck bool
	afterSetRemote              func()
	beforeCertCheck             func()
	pingInterval                time.Duration
	onDial                      func()
	onNewPeerConnection         func()
	onGathered                  func(*webrtc.ICECandidate)
	maxOperations               int
	maxConns                    int
	beforeOffer                 func()
	bindOtherFingerprint        bool
	requireRelayPair            bool
	restartRequireRelayPair     bool
	restartRemoteCert           func([]byte) []byte
	restartSelectedPair         pairRead
	engineStreams               *session.Budget
	resourceBudget              func() *session.Budget
	beforeOpPolicyCheck         func(protocol.Grant)
	beforeCounter               func()
	onBackoff                   func(time.Duration)
	noViewFilter                bool
	beforeServe                 func()
	relayFallbackAfter          time.Duration
	retireGrace                 time.Duration
	afterOfferWrite             func()
	watchWoke                   func()

	guestBudget    func(kind string) *session.Budget
	noGuestBudgets bool

	trustPoll time.Duration
	// The guest paths stay built and tested, but no engine admits a guest: a guest holds no key
	// the machine has seen. Only a test sets this.
	guests bool
}

type Engine struct {
	cfg      Config
	log      *log.Logger
	verifier *protocol.PermitVerifier
	roster   *pinnedRoster
	// The answers given, for a browser that asks again.
	replies *replyLog

	mu         sync.Mutex
	enr        devstate.Enrollment
	ctrl       *ctrl
	conns      map[string]*hostConn
	closedKept []*wire.ConnectionClosed

	// The control plane's last word, held while there is no session so that an open view
	// outlives a reconnect.
	agentView atomic.Bool

	policyGen atomic.Uint64
	opsCtx    context.Context
	opSlots   chan struct{}
	streams   *session.Budget
	guests    *session.Budget

	resMu     sync.Mutex
	resources map[string]*resourceEntry
}

const maxOperations = 16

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
	roster := newPinnedRoster(cfg.Dir, e.MachineID, func(format string, args ...any) {
		cfg.Logger.Print(display.Sprintf(format, args...))
	}, cfg.WallClock)
	roster.refresh()
	secret, epoch, err := cfg.Dir.SecretFor(roster.secretMark())
	if err != nil {
		return nil, err
	}
	replies := newReplyLog()
	v, err := protocol.NewPermitVerifier(protocol.VerifierConfig{
		CPOrigin:    e.CPOrigin,
		MachineID:   e.MachineID,
		KeyVersion:  e.KeyVersion,
		Owner:       e.Principal(),
		Policy:      cfg.Policy,
		Resources:   cfg.Resources.Exists,
		Shares:      sharesOf(cfg.Resources),
		Devices:     roster,
		Secret:      secret,
		SecretEpoch: epoch,
		Replies:     replies,
		Counters:    roster,
		Wall:        cfg.WallClock,
		Clock:       cfg.Clock,
	})
	if err != nil {
		return nil, err
	}
	if sh, ok := cfg.Resources.(Sharer); ok {
		sh.OnSharesChanged(v.PolicyChanged)
	}
	ops := maxOperations
	if cfg.hooks.maxOperations > 0 {
		ops = cfg.hooks.maxOperations
	}
	eng := &Engine{
		cfg:       cfg,
		replies:   replies,
		log:       cfg.Logger,
		verifier:  v,
		roster:    roster,
		enr:       *e,
		conns:     map[string]*hostConn{},
		streams:   engineBudget(cfg),
		guests:    guestBudget(cfg, "engine"),
		resources: map[string]*resourceEntry{},
		opSlots:   make(chan struct{}, ops),
	}
	roster.advanced = func() {
		v.PolicyChanged()
		eng.sendRosterAck()
	}
	roster.secretReplaced = v.SetSecret
	roster.beforeCounter = cfg.hooks.beforeCounter
	return eng, nil
}

func (a *Engine) Run(ctx context.Context) error {
	a.opsCtx = ctx
	go a.watchRoster(ctx)
	final, finalErr := devstate.ControlStopped, ""
	defer func() {
		a.closeAll(closeReason{wire: "failed", audit: protocol.ReasonLease})
		a.status(final, finalErr)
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
			// Durable, so a supervisor's restart does not authenticate into 4010 again.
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
		// Only a healthy session resets the backoff: a CP that closes right after hello_ack, or a
		// clone and its original superseding each other, must still back off.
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

// A roster replaced or removed ends the connections it admitted, within a poll.
func (a *Engine) watchRoster(ctx context.Context) {
	ival := trustPoll
	if a.cfg.hooks.trustPoll > 0 {
		ival = a.cfg.hooks.trustPoll
	}
	t := time.NewTicker(ival)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			a.rosterChanged()
		}
	}
}

// lem approve --replace makes a new secret with the new roster: from then on requests sealed
// under the old one do not open.
func (a *Engine) rosterChanged() {
	if a.roster.refresh() {
		if s, epoch, err := a.cfg.Dir.SecretFor(a.roster.secretMark()); err != nil {
			a.logf("machine secret: %v", err)
		} else {
			a.verifier.SetSecret(s, epoch)
		}
		a.verifier.PolicyChanged()
		a.sendRosterAck()
	}
}

func (a *Engine) CPNow() (time.Time, bool) { return a.verifier.CPNow() }

// The resource side admits an app's guest only then, as the verifier does.
func (a *Engine) AppSharing() bool { return a.verifier.AppSharing() }

// Whether the owner's account has the agent view. It admits nobody: guests are refused by their grant.
func (a *Engine) AgentView() bool { return a.agentView.Load() }

func jitter(d time.Duration) time.Duration {
	return time.Duration(float64(d) * (0.8 + 0.4*rand.Float64()))
}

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

// The control session's version; 0 with none.
func (a *Engine) version() int {
	a.mu.Lock()
	c := a.ctrl
	a.mu.Unlock()
	if c == nil {
		return 0
	}
	return c.version()
}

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

const maxClosedKept = 256

// The CP keeps a machine's connections across control sessions, so a report made with no
// session serving is kept and sent once the next one serves.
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

func sharesOf(r Resources) protocol.ShareStore {
	if sh, ok := r.(Sharer); ok {
		return sh
	}
	return nil
}

// Every string and error argument is sanitised: they can carry text from the CP or a peer.
func (a *Engine) logf(format string, args ...any) {
	_ = a.log.Output(2, display.Sprintf(format, args...))
}

func engineBudget(cfg Config) *session.Budget {
	if b := cfg.hooks.engineStreams; b != nil {
		return b
	}
	return session.NewEngineBudget()
}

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

// A terminal's guests are kept out of the engine-wide guest budget as its owner is out of the
// engine's, so that no app's guests can refuse them.
func (a *Engine) guestBudgets(id, sub string, app bool) ([]*session.Budget, []string) {
	if a.cfg.hooks.noGuestBudgets {
		return nil, nil
	}
	appKey, personKey := "guests\x00"+id, "guest\x00"+id+"\x00"+sub
	b := []*session.Budget{a.heldBudget(appKey, func() *session.Budget { return guestBudget(a.cfg, "app") }),
		a.heldBudget(personKey, func() *session.Budget { return guestBudget(a.cfg, "person") })}
	if app {
		b = append(b, a.guests)
	}
	return b, []string{appKey, personKey}
}

type resourceEntry struct {
	budget *session.Budget
	conns  int
}

// A resource open in many tabs exhausts only its own budget.
func (a *Engine) resourceBudget(id string) *session.Budget {
	return a.heldBudget(id, func() *session.Budget {
		if f := a.cfg.hooks.resourceBudget; f != nil {
			return f()
		}
		return session.NewResourceBudget()
	})
}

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

func (a *Engine) releaseResourceBudget(id string) {
	a.resMu.Lock()
	defer a.resMu.Unlock()
	if e, ok := a.resources[id]; ok {
		if e.conns--; e.conns <= 0 {
			delete(a.resources, id)
		}
	}
}

func (a *Engine) heldResourceBudgets() int {
	a.resMu.Lock()
	defer a.resMu.Unlock()
	return len(a.resources)
}
