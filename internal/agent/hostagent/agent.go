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

// Package hostagent is the transport and identity side of the long-lived
// host agent (`lem agent run`): the authenticated control channel to the
// control plane (ADR-0002 §7, ADR-0004 §9), connection handling with the
// permit and peer-binding order of ADR-0002 §9, leases and revocation
// (§10), and the stream router that admits every stream against the
// connection's Grant (ADR-0004 §6.3) before the resource side sees it.
//
// The resource side is reached only through Resources.
package hostagent

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/lem-app/lem/internal/agent/devstate"
	"github.com/lem-app/lem/internal/protocol"
)

// ErrRevoked is returned by Run when the control plane closed the session
// with 4010: the machine was removed, and the agent stops retrying.
var ErrRevoked = errors.New("hostagent: this machine was revoked by its owner")

// Config is everything the agent needs. Dir, Key, Enrollment, Policy and
// Resources are required.
type Config struct {
	Dir          *devstate.Dir
	Key          *devstate.DeviceKey
	Enrollment   *devstate.Enrollment
	Policy       PolicyStore
	Resources    Resources
	AgentVersion string // printable ASCII, at most 64 bytes

	Clock     protocol.Clock   // monotonic: leases and CP time; nil = protocol.SystemClock()
	WallClock func() time.Time // agent_time only; nil = time.Now
	Logger    *log.Logger      // nil = log.Default()

	// BackoffMin and BackoffMax bound the reconnect delay: 1 s doubling to
	// 60 s, each wait ±20 % (ADR-0002 §7.1). Zero means those defaults.
	BackoffMin, BackoffMax time.Duration

	hooks hooks // test seams, set only by this package's tests
}

// hooks are test seams. Production leaves every one zero.
type hooks struct {
	disablePionFingerprintCheck bool                       // N-22: only the post-DTLS check may catch the mismatch
	afterSetRemote              func()                     // widen the window after SetRemoteDescription
	beforeCertCheck             func()                     // delay the post-DTLS check
	pingInterval                time.Duration              // websocket keepalive
	onDial                      func()                     // count control dials
	onNewPeerConnection         func()                     // count PeerConnections (N-15)
	onGathered                  func(*webrtc.ICECandidate) // every candidate pion gathered, before filtering (N-26)
}

// Agent is one running host agent.
type Agent struct {
	cfg      Config
	log      *log.Logger
	verifier *protocol.PermitVerifier

	mu    sync.Mutex
	enr   devstate.Enrollment // current: continuity token and anchors rotate
	ctrl  *ctrl               // the authenticated control session, nil between sessions
	conns map[string]*hostConn

	policyGen atomic.Uint64 // bumped on every persisted policy change
	opsCtx    context.Context
}

// New checks the configuration and builds the verifier.
func New(cfg Config) (*Agent, error) {
	if cfg.Dir == nil || cfg.Key == nil || cfg.Enrollment == nil || cfg.Policy == nil || cfg.Resources == nil {
		return nil, errors.New("hostagent: Dir, Key, Enrollment, Policy and Resources are required")
	}
	if err := cfg.Enrollment.Validate(); err != nil {
		return nil, err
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
	if cfg.AgentVersion == "" {
		cfg.AgentVersion = "lem-dev"
	}
	e := cfg.Enrollment
	v, err := protocol.NewPermitVerifier(protocol.VerifierConfig{
		CPOrigin:   e.CPOrigin,
		MachineID:  e.MachineID,
		KeyVersion: e.KeyVersion,
		Owner:      e.Principal(),
		Policy:     cfg.Policy,
		Resources:  cfg.Resources.Exists,
		Clock:      cfg.Clock,
	})
	if err != nil {
		return nil, err
	}
	return &Agent{
		cfg:      cfg,
		log:      cfg.Logger,
		verifier: v,
		enr:      *e,
		conns:    map[string]*hostConn{},
	}, nil
}

// Run keeps a control session up until ctx ends or the machine is revoked.
// Established connections outlive a lost control session until their
// leases end (ADR-0002 §10); everything is closed when Run returns.
func (a *Agent) Run(ctx context.Context) error {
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
			a.log.Printf("control: %v", ErrRevoked)
			a.closeAll(closeReason{wire: "revoked", audit: protocol.ReasonRevoked})
			final, finalErr = devstate.ControlRevoked, ErrRevoked.Error()
			return ErrRevoked
		}
		msg := ""
		if err != nil {
			msg = err.Error()
			a.log.Printf("control: %v", err)
		}
		a.status(devstate.ControlDisconnected, msg)
		// A session that reached hello_ack resets the backoff; a 4003
		// session never does (ADR-0004 §9), so it settles at the maximum.
		if res.established && !res.version {
			delay = a.cfg.BackoffMin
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

// jitter is d ±20 %.
func jitter(d time.Duration) time.Duration {
	return time.Duration(float64(d) * (0.8 + 0.4*rand.Float64()))
}

// status writes status.json for `lem status`; failures are logged only.
func (a *Agent) status(control, lastErr string) {
	a.mu.Lock()
	n := len(a.conns)
	a.mu.Unlock()
	if err := a.cfg.Dir.SaveStatus(devstate.Status{
		PID: os.Getpid(), Control: control, Since: a.cfg.WallClock().UnixMilli(),
		LastError: lastErr, Connections: n,
	}); err != nil {
		a.log.Printf("status: %v", err)
	}
}

// send puts msg on the current control session, if there is one. A
// message for a session that ended is dropped: the CP has forgotten the
// connection or the request with that session.
func (a *Agent) send(msg any) {
	a.mu.Lock()
	c := a.ctrl
	a.mu.Unlock()
	if c == nil {
		return
	}
	if err := c.send(msg); err != nil {
		a.log.Printf("control: send %T: %v", msg, err)
	}
}

func (a *Agent) logf(format string, args ...any) { a.log.Output(2, fmt.Sprintf(format, args...)) }
