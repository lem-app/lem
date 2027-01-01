// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package dial reaches the services of the owner's other machines: it asks the control plane for a
// connection to one, proves which machine this is and checks which machine answers, and opens streams
// on it. The host package is the other end.
package dial

import (
	"context"
	crand "crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A connection that could not be made is not tried again before BackoffMin, doubled with each further
// one up to BackoffMax.
const (
	BackoffMin = time.Second
	BackoffMax = 60 * time.Second
	// Each wait is longer or shorter by up to this part of itself.
	backoffSpread = 0.2
)

var (
	ErrEnded   = errors.New("dial: this machine has no access to that service now")
	ErrOffline = errors.New("dial: the control plane is not reached now")
	ErrChanged = errors.New("dial: the other machine answered under another key than the owner named")
	ErrNoPath  = errors.New("dial: no path to the other machine")
	ErrStopped = errors.New("dial: the engine is stopping")
)

// RefusedError is the control plane's refusal.
type RefusedError struct {
	Code string
	Wait time.Duration
}

func (e *RefusedError) Error() string { return "dial: refused: " + e.Code }

// ClosedError is the control plane's word that the connection ended.
type ClosedError struct{ Reason string }

func (e *ClosedError) Error() string { return "dial: the other machine's side ended: " + e.Reason }

// Record is what the owner said of one service: at which machine it is, and under which key that
// machine answers.
type Record struct {
	ID         string
	Machine    string
	KeyVersion uint32
	KeyID      protocol.KeyID
	Resource   string
}

// Network is this machine's sockets for one connection.
type Network interface {
	Settings() webrtc.SettingEngine
	// Refresh lists the machine's addresses as they are now, for the gathering that follows.
	Refresh(done <-chan struct{}) error
	// UDPAnswers is whether the relay among servers answers over UDP.
	UDPAnswers(servers []wire.ICEServer, done <-chan struct{}) bool
}

type Config struct {
	Origin     string
	Machine    string
	KeyVersion uint32
	Key        [32]byte
	Sign       func(message []byte) []byte

	// Record is the access held under id while it is good, and how soon at the latest to ask again.
	// It must not call the Dialer.
	Record      func(id string) (r Record, again time.Duration, good bool)
	Send        func(msg any)
	Envelope    func() wire.Envelope
	Certificate func() (webrtc.Certificate, protocol.Fingerprint, error)
	Network     func(relay bool) Network
	Clock       protocol.Clock
	Logf        func(format string, args ...any)
	// Moved is told when what State says may be another now. It must not block or call the Dialer.
	Moved func()
}

type State int

const (
	Idle State = iota
	Connected
	// The machine that answers is not the one the owner named, which is not the same as one that is off.
	Changed
)

type Dialer struct {
	cfg Config
	key protocol.KeyID

	mu      sync.Mutex
	online  bool
	stopped bool
	targets map[string]*target
	// By the ID of the request until the control plane has named the connection, and by that then.
	conns map[string]*conn

	running sync.WaitGroup
}

type target struct {
	call    *call
	changed bool
	last    error
	delay   time.Duration
	until   time.Duration
}

// call is the making of one connection and its life, which all who ask meanwhile share.
type call struct {
	rec    Record
	ctx    context.Context
	end    context.CancelCauseFunc
	made   chan struct{}
	over   chan struct{}
	conn   *conn
	stopAt func() bool
}

func New(cfg Config) (*Dialer, error) {
	key, err := protocol.ParseMachineKey(protocol.KeyAlgEd25519, cfg.Key[:])
	if err != nil {
		return nil, err
	}
	return &Dialer{cfg: cfg, key: key.ID(), targets: map[string]*target{}, conns: map[string]*conn{}}, nil
}

// Open is a new stream to the service held under id, over the connection there is or a new one.
func (d *Dialer) Open(ctx context.Context, id string) (*Stream, error) {
	for {
		c, err := d.call(id)
		if err != nil {
			return nil, err
		}
		select {
		case <-c.made:
		case <-c.over:
			if isClosed(c.made) {
				continue
			}
			return nil, context.Cause(c.ctx)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		syn, err := json.Marshal(struct {
			Type     string `json:"type"`
			Resource string `json:"resource"`
		}{"tcp", c.rec.Resource})
		if err != nil {
			return nil, err
		}
		st, err := c.conn.sess.open(ctx, syn)
		if !errors.Is(err, errOver) {
			return st, err
		}
		select {
		case <-c.over:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (d *Dialer) State(id string) State {
	d.mu.Lock()
	defer d.mu.Unlock()
	t := d.targets[id]
	switch {
	case t == nil:
		return Idle
	case t.changed:
		return Changed
	case t.call != nil && isClosed(t.call.made):
		return Connected
	}
	return Idle
}

func isClosed(c <-chan struct{}) bool {
	select {
	case <-c:
		return true
	default:
		return false
	}
}

func (d *Dialer) call(id string) (*call, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.stopped {
		return nil, ErrStopped
	}
	rec, again, good := d.cfg.Record(id)
	d.judge(id, rec, good)
	if !good {
		return nil, ErrEnded
	}
	t := d.targets[id]
	if t == nil {
		t = &target{}
		d.targets[id] = t
	}
	switch {
	case t.call != nil && t.call.ctx.Err() == nil:
		return t.call, nil
	case !d.online:
		return nil, ErrOffline
	case t.last != nil && d.cfg.Clock.Now() < t.until:
		return nil, t.last
	}
	c := &call{rec: rec, made: make(chan struct{}), over: make(chan struct{})}
	c.ctx, c.end = context.WithCancelCause(context.Background())
	t.call = c
	d.lookAgain(c, again)
	d.running.Go(func() { d.run(t, c) })
	return c, nil
}

// judge ends the connection under a record that is not good any more, or is another now. It is called
// with mu held.
func (d *Dialer) judge(id string, rec Record, good bool) {
	t := d.targets[id]
	if t == nil {
		return
	}
	if t.call != nil && (!good || rec != t.call.rec) {
		t.call.finish(ErrEnded)
		t.changed, t.last = false, nil
	}
	if !good {
		delete(d.targets, id)
	}
}

// lookAgain is called with mu held.
func (d *Dialer) lookAgain(c *call, after time.Duration) {
	if c.stopAt != nil {
		c.stopAt()
	}
	c.stopAt = d.cfg.Clock.AfterFunc(max(0, after), func() { d.look(c.rec.ID) })
}

func (d *Dialer) look(id string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	rec, again, good := d.cfg.Record(id)
	d.judge(id, rec, good)
	if t := d.targets[id]; t != nil && t.call != nil && t.call.ctx.Err() == nil {
		d.lookAgain(t.call, again)
	}
}

// Recheck is for after whatever may have changed the records or taken one away.
func (d *Dialer) Recheck() {
	d.mu.Lock()
	ids := make([]string, 0, len(d.targets))
	for id := range d.targets {
		ids = append(ids, id)
	}
	d.mu.Unlock()
	for _, id := range ids {
		d.look(id)
	}
}

// Online says whether a control session that carries these connections serves. One that is made lives
// without; one still being made needs it for the rest of its handshake.
func (d *Dialer) Online(on bool) {
	d.mu.Lock()
	d.online = on
	var made []*conn
	for _, t := range d.targets {
		switch {
		case t.call == nil:
		case isClosed(t.call.made):
			made = append(made, t.call.conn)
		case !on:
			t.call.finish(ErrOffline)
		}
	}
	d.mu.Unlock()
	for _, c := range made {
		if on {
			c.push(back{})
		}
	}
}

// Close ends every connection and returns once each has.
func (d *Dialer) Close() {
	d.mu.Lock()
	d.stopped = true
	for _, t := range d.targets {
		if t.call != nil {
			t.call.finish(ErrStopped)
		}
	}
	d.mu.Unlock()
	d.running.Wait()
}

// finish ends the call for everybody who holds one of its streams, and has what it runs clean up.
func (c *call) finish(why error) {
	c.end(why)
	if isClosed(c.made) {
		c.conn.sess.end(why)
	}
}

func (d *Dialer) run(t *target, c *call) {
	err := d.connect(c, protocol.TransportAuto)
	if errors.Is(err, ErrNoPath) && d.pause(t, c, err) {
		err = d.connect(c, protocol.TransportRelay)
	}
	d.mu.Lock()
	c.finish(err)
	c.stopAt()
	if t.call == c {
		t.call = nil
		if why := context.Cause(c.ctx); !isClosed(c.made) && !errors.Is(why, ErrEnded) {
			d.failed(t, why)
		}
	}
	d.mu.Unlock()
	close(c.over)
	d.moved()
	d.cfg.Logf("machine access %s: %v", c.rec.ID, context.Cause(c.ctx))
}

// failed is called with mu held.
func (d *Dialer) failed(t *target, err error) time.Duration {
	t.last = err
	t.delay = min(max(2*t.delay, BackoffMin), BackoffMax)
	wait := jitter(t.delay)
	var no *RefusedError
	if errors.As(err, &no) {
		wait = max(wait, no.Wait)
	}
	t.until = d.cfg.Clock.Now() + wait
	// Until the machine the owner named answers: one that is off meanwhile says nothing of who it is.
	if errors.Is(err, ErrChanged) && !t.changed {
		t.changed = true
		d.moved()
	}
	return wait
}

func jitter(d time.Duration) time.Duration {
	return time.Duration(float64(d) * (1 - backoffSpread + 2*backoffSpread*rand.Float64()))
}

func (d *Dialer) pause(t *target, c *call, err error) bool {
	d.mu.Lock()
	wait := d.failed(t, err)
	d.mu.Unlock()
	over := make(chan struct{})
	defer d.cfg.Clock.AfterFunc(wait, func() { close(over) })()
	select {
	case <-over:
		return true
	case <-c.ctx.Done():
		return false
	}
}

// connect makes one connection and stays with it to its end.
func (d *Dialer) connect(c *call, transport protocol.Transport) error {
	return newConn(d, c, transport).run()
}

func (d *Dialer) made(c *conn) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if c.ctx.Err() != nil {
		return false
	}
	c.call.conn = c
	if t := d.targets[c.rec.ID]; t != nil {
		t.last, t.delay, t.changed = nil, 0, false
	}
	close(c.call.made)
	d.moved()
	return true
}

func (d *Dialer) moved() {
	if d.cfg.Moved != nil {
		d.cfg.Moved()
	}
}

func (d *Dialer) isMade(c *conn) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return c.call.conn == c
}

func (d *Dialer) isOnline() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.online
}

func (d *Dialer) late(c *conn) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if c.call.conn != c {
		c.end(errLate)
	}
}

func newID() string {
	b := make([]byte, 16)
	_, _ = crand.Read(b)
	return protocol.EncodeBase64URL(b)
}

func (d *Dialer) asks(c *conn) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.conns[c.rid] = c
}

// name gives cid to the attempt that asked under rid, which is nil once that attempt has ended.
func (d *Dialer) name(rid, cid string) (*conn, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	c := d.conns[rid]
	if c == nil {
		return nil, nil
	}
	if c.cid != "" || d.conns[cid] != nil {
		return c, fmt.Errorf("dial: a second connection named %s", cid)
	}
	c.cid, d.conns[cid] = cid, c
	return c, nil
}

// forget returns the ID the connection was given, and has it take no message more.
func (d *Dialer) forget(c *conn) (cid string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.conns, c.rid)
	delete(d.conns, c.cid)
	return c.cid
}

func (d *Dialer) named(key string) *conn {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.conns[key]
}

// Handle takes a message of the control plane's about these connections, and says whether it was one.
func (d *Dialer) Handle(msg any) bool {
	var c *conn
	switch m := msg.(type) {
	case *wire.PeerConnection:
		// Named here, so that what follows on the control channel finds it.
		var err error
		if c, err = d.name(m.RID, m.CID); err != nil {
			c.end(err)
			return true
		}
		if c == nil {
			d.cfg.Send(&wire.PeerClosed{Envelope: d.cfg.Envelope(), CID: m.CID, Reason: "failed"})
		}
	case *wire.PeerError:
		if c = d.named(m.RID); m.RID == "" {
			c = d.named(m.CID)
		}
	case *wire.PeerOffer:
		c = d.named(m.CID)
	case *wire.PeerICE:
		c = d.named(m.CID)
	case *wire.PeerClosed:
		c = d.named(m.CID)
	case *wire.PeerRestart:
		c = d.named(m.CID)
	default:
		return false
	}
	if c != nil {
		c.push(msg)
	}
	return true
}
