// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"errors"
	"log"
	"math/rand/v2"
	"net/netip"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/transport/v5"
	"github.com/pion/webrtc/v4"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/dial"
	"github.com/lem-app/lem/internal/engine/display"
	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/connector"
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
	// Told that so many changes of one kind were made to the lock: the gate's word for the kind, and
	// the head the last of them made. It must not wait, and calls done once, when the owner has been
	// told or cannot be.
	LockChanged func(what, head string, n int, done func())

	Clock     protocol.Clock
	WallClock func() time.Time
	Logger    *log.Logger

	BackoffMin, BackoffMax time.Duration

	// Where the user's programs ask for the services of the owner's other machines; "" takes none.
	ConnectSocket string

	hooks hooks
}

type pairRead func(*webrtc.ICECandidatePair, error) (*webrtc.ICECandidatePair, error)

type hooks struct {
	disablePionFingerprintCheck bool
	afterSetRemote              func()
	afterVerdict                func()
	beforeCertCheck             func()
	pingInterval                time.Duration
	onDial                      func()
	listAddresses               func() ([]*transport.Interface, error)
	onNewPeerConnection         func()
	dialNet                     func(transport.Net) transport.Net
	onGathered                  func(*webrtc.ICECandidate)
	onSend                      func(b []byte, to netip.AddrPort)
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
	onBackoff                   func(time.Duration)
	noViewFilter                bool
	beforeServe                 func()
	relayFallbackAfter          time.Duration
	retireGrace                 time.Duration
	closeWait                   time.Duration
	prflxWait                   time.Duration
	afterOfferWrite             func()
	watchWoke                   func()

	guestBudget    func(kind string) *session.Budget
	noGuestBudgets bool
}

type Engine struct {
	cfg      Config
	log      *log.Logger
	verifier *protocol.PermitVerifier
	gate     *gate.Gate
	names    *sealedNames
	dialer   *dial.Dialer
	moved    chan struct{}                              // the access to other machines, perhaps
	linked   chan struct{}                              // how it stands
	without  atomic.Pointer[map[string]connector.State] // the services without their port, and why
	// The answers given, for a browser that asks again.
	replies *replyLog
	// Held from asking for the lock's news to having told all of it, so that it is told in order.
	newsMu sync.Mutex
	// Tellings of the lock's news that have not ended.
	untoldMu sync.Mutex
	untold   int

	addresses *addressList

	mu         sync.Mutex
	enr        devstate.Enrollment
	ctrl       *ctrl
	conns      map[string]*hostConn
	closedKept []*wire.ConnectionClosed
	// Connections whose browser is still being told of the end.
	closing sync.WaitGroup

	// The control plane's last word, held while there is no session so that an open view
	// outlives a reconnect.
	agentView atomic.Bool

	policyGen atomic.Uint64
	opsCtx    context.Context
	opSlots   chan struct{}
	streams   *session.Budget
	guests    *session.Budget
	machines  *session.Budget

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
		cfg.hooks.pingInterval = pingInterval
	}
	if cfg.hooks.closeWait <= 0 {
		cfg.hooks.closeWait = resources.CloseWait
	}
	if cfg.EngineVersion == "" {
		cfg.EngineVersion = "lem-dev"
	}
	e := cfg.Enrollment
	g, err := openGate(cfg.Dir, e, cfg.WallClock, cfg.Key.Public())
	if err != nil {
		return nil, err
	}
	if err := g.Problem(); err != nil {
		what := "until lem lock off is run on this machine"
		if gate.CodeOf(err) == gate.Unwritable {
			what = "until the disk works again"
		}
		cfg.Logger.Printf("engine: %s: %v; nobody is let in %s", gate.File, err, what)
	}
	var v *protocol.PermitVerifier
	names := newSealedNames(e.CPOrigin, e.Owner.Sub, e.MachineID, e.KeyVersion)
	secret, epoch := g.Secret(func(s protocol.MachineSecret, epoch uint32) {
		v.SetSecret(s, epoch)
		if err := names.replace(s, epoch); err != nil {
			cfg.Logger.Printf("engine: names: %v", err)
		}
	})
	if err := names.setSecret(secret, epoch); err != nil {
		return nil, err
	}
	// The list of browsers an earlier release kept: nothing reads it now.
	for _, name := range []string{"trust.json", "trust.json.lock"} {
		if err := cfg.Dir.Remove(name); err != nil {
			cfg.Logger.Printf("engine: %v", err)
		}
	}
	replies := newReplyLog()
	v, err = protocol.NewPermitVerifier(protocol.VerifierConfig{
		CPOrigin:    e.CPOrigin,
		MachineID:   e.MachineID,
		KeyVersion:  e.KeyVersion,
		Owner:       e.Principal(),
		Policy:      cfg.Policy,
		Resources:   cfg.Resources.Exists,
		Shares:      sharesOf(cfg.Resources),
		Grants:      grantsOf(cfg.Resources),
		Secret:      secret,
		SecretEpoch: epoch,
		Replies:     replies,
		Wall:        cfg.WallClock,
		Clock:       cfg.Clock,
	})
	if err != nil {
		return nil, err
	}
	if mk, ok := cfg.Resources.(MachineKeeper); ok {
		mk.SetProven(g)
		g.ListedBy(func(id string) bool {
			_, _, held := mk.MachineAccess(id)
			return held
		})
	}
	ops := maxOperations
	if cfg.hooks.maxOperations > 0 {
		ops = cfg.hooks.maxOperations
	}
	list := listAddresses
	if cfg.hooks.listAddresses != nil {
		list = cfg.hooks.listAddresses
	}
	a := &Engine{
		cfg:       cfg,
		addresses: &addressList{list: list, late: addressesLate, logf: cfg.Logger.Printf},
		replies:   replies,
		log:       cfg.Logger,
		moved:     make(chan struct{}, 1),
		linked:    make(chan struct{}, 1),
		verifier:  v,
		gate:      g,
		names:     names,
		enr:       *e,
		conns:     map[string]*hostConn{},
		streams:   engineBudget(cfg),
		guests:    guestBudget(cfg, "engine"),
		machines:  guestBudget(cfg, "machines"),
		resources: map[string]*resourceEntry{},
		opSlots:   make(chan struct{}, ops),
	}
	if a.dialer, err = a.newDialer(); err != nil {
		return nil, err
	}
	if sh, ok := cfg.Resources.(Sharer); ok {
		sh.OnSharesChanged(func() {
			v.PolicyChanged()
			a.accessMoved()
		})
		sh.RefuseShares(g.ShareGone)
	}
	g.OnNews(a.lockNews)
	return a, nil
}

func (a *Engine) Run(ctx context.Context) error {
	a.opsCtx = ctx
	// Before the first connection asks, so that it seldom waits and later ones have a list to fall back on.
	a.addresses.start()
	defer a.serveConnect(ctx)()
	final, finalErr := devstate.ControlStopped, ""
	defer func() {
		a.closeAll(closeReason{wire: "failed", audit: protocol.ReasonLease})
		a.dialer.Close()
		// The process ends next, and a browser that was not told waits for its path to fail.
		told := make(chan struct{})
		go func() { a.closing.Wait(); close(told) }()
		select {
		case <-told:
		case <-time.After(a.cfg.hooks.closeWait):
			a.logf("engine: stopping without the end of every connection after %v", a.cfg.hooks.closeWait)
		}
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

func (a *Engine) session() *ctrl {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.ctrl
}

func (a *Engine) send(msg any) {
	if c := a.session(); c != nil {
		a.sendOn(c, msg)
	}
}

func (a *Engine) sendOn(c *ctrl, msg any) {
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

func grantsOf(r Resources) protocol.GrantStore {
	gs, _ := r.(protocol.GrantStore)
	return gs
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
	case "machines":
		return session.NewMachineBudget()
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

func (a *Engine) machineBudgets(id, machine string) ([]*session.Budget, []string) {
	machineKey, serviceKey := "machine\x00"+machine, "machine\x00"+machine+"\x00"+id
	return []*session.Budget{a.machines, a.heldBudget(machineKey, session.NewOneMachineBudget),
		a.heldBudget(serviceKey, session.NewOneMachineServiceBudget)}, []string{machineKey, serviceKey}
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
