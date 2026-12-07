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

package host

import (
	"context"
	"io"
	"net/http"
	"net/netip"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Resources is what the transport needs from the resource side (ADR-0004
// §4, §6.3, §8, §9): terminals, app routes, durable state and operations
// live behind it. In the engine it is the resources.Manager (FromManager);
// this package's tests use a fake.
//
// The transport authenticates, verifies permits and runs its own first
// admission pass against the lease; the resource side admits again
// (ADR-0004 §6.3 steps 1-6) with the verifier's own values, and its
// refusals are resource.Error values: resource.NotFound() for steps 1-5,
// whose code and message alone build the stream reset.
type Resources interface {
	// Hello is what hello reports about local state.
	Hello(ctx context.Context) HelloInfo
	// Snapshot is the current inventory, already reduced to the ADR-0004
	// §9 allowlist. ok is false while degraded: no snapshot is sent.
	Snapshot() (inv Inventory, ok bool)
	// Changed is signalled (already debounced) when the inventory changed.
	Changed() <-chan struct{}

	// Exists reports whether ref names an existing, active resource of
	// that kind (ADR-0002 §8.3 item 8). It runs with verifier locks held,
	// so it must answer from memory and not block.
	Exists(ref protocol.Ref) bool
	// Named reports whether ref names a resource of that kind in any
	// state, one that holds a name: item 8 for terminal.rename and
	// app.rename (VerifierConfig.Named). The same rules as Exists.
	Named(ref protocol.Ref) bool
	// Replay is VerifierConfig.Replay (ADR-0002 §8.3 item 8's exception):
	// an exact resend of a finished operation on a resource now gone.
	Replay(p protocol.Principal, opKey string, reqHash [32]byte, res protocol.Ref) bool

	// SetOrigins takes hello_ack's origin_suffix and origin_port (the
	// Origin rule's input, ADR-0003 §6.2).
	SetOrigins(suffix string, port int) error
	// HelloAck persists hello_ack.policy_epoch; it only ever raises it.
	HelloAck(epoch uint64) error
	// PolicyRevoke persists policy.revoke (ADR-0002 §10): the epoch, and
	// each permit ID for 180 s of CP time from cpNow.
	PolicyRevoke(epoch uint64, permitIDs []string, cpNow time.Time) error

	// OpenTerminalStream attaches to a terminal for one admitted
	// "terminal" stream (ADR-0004 §4.1.3), in the SYN's mode (control, or
	// view: read-only, ADR-0010 §7.2). It may block briefly (tmux).
	OpenTerminalStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, mode AttachMode, cols, rows uint16, copies bool) (TerminalStream, error)
	// OpenAppStream binds one admitted "http" or "websocket" stream to the
	// app's fixed upstream (ADR-0004 §4.2).
	OpenAppStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref) (AppUpstream, error)

	// ApplyOperation runs one verified operation (ADR-0004 §3.4) and
	// returns its operation.result for the request whose envelope id is
	// requestID; accepted, if called, carries the running result first.
	// version is the control version of the session that carried it: the
	// document's args are checked at it (wire.DecodeOperationAt).
	ApplyOperation(ctx context.Context, op protocol.VerifiedOperation, version int, requestID string, accepted func(wire.OperationResult)) wire.OperationResult
}

// TerminalStream is one attachment (resources.TerminalStream): Read gives
// output, Write sends input, Resize sets the PTY size; Close is what a
// FIN, a reset or the end of the stream calls. Done is closed when the
// attach client exited or the stream was closed (lease end, revocation,
// terminal.stop); Exit is then the exit trailer.
type TerminalStream interface {
	io.ReadWriteCloser
	Resize(cols, rows uint16)
	Done() <-chan struct{}
	Exit() []byte
}

// AppUpstream is one app stream's way to its fixed upstream
// (resources.AppUpstream). The Origin rule lives there: RoundTrip and
// DialWebSocket get the browser's Origin unchanged.
type AppUpstream interface {
	RoundTrip(req *http.Request) (*http.Response, error)
	DialWebSocket(ctx context.Context, path, rawQuery string, h http.Header) (*websocket.Conn, *http.Response, error)
	Done() <-chan struct{}
	Close() error
}

// HelloInfo is the local-state part of hello (ADR-0004 §8, §9).
type HelloInfo struct {
	StateID      string // 16 random bytes, base64url
	InventorySeq uint64
	Degraded     string // "", "state_lost" or "newer_schema"
	Capabilities []wire.Capability
}

// Inventory is one inventory.snapshot. Grants and AttachedBy are sent only
// on a session that negotiated wire.VersionSharing.
type Inventory struct {
	StateID    string
	Seq        uint64
	Items      []wire.InventoryItem
	Grants     []wire.ShareItem
	AttachedBy []wire.Attachment
}

// Sharer is the resource side's share list (ADR-0010 §6), when it has
// one: the verifier reads it (protocol.ShareStore), policy.revoke's grants
// delete from it, and its changes re-check every lease.
type Sharer interface {
	protocol.ShareStore
	RevokeShares(ids []string, cpNow time.Time) error
	OnSharesChanged(f func())
}

// AttachMode is the terminal SYN's mode: control, or view (read-only, a
// "Can view" guest's and anyone's who asks for it; ADR-0010 §6.3).
type AttachMode string

const (
	AttachControl AttachMode = "control"
	AttachView    AttachMode = "view"
)

// StreamType is an app stream's SYN type.
type StreamType string

const (
	StreamHTTP      StreamType = "http"
	StreamWebSocket StreamType = "websocket"
)

// FromManager is the engine's Resources: the resource side's façade.
func FromManager(m *resources.Manager) Resources { return managerResources{m} }

type managerResources struct{ m *resources.Manager }

func (r managerResources) Hello(ctx context.Context) HelloInfo {
	h := r.m.Hello(ctx)
	return HelloInfo{StateID: h.StateID, InventorySeq: h.InventorySeq, Degraded: h.Degraded, Capabilities: h.Capabilities}
}

func (r managerResources) Snapshot() (Inventory, bool) {
	s, ok := r.m.Snapshot()
	return Inventory{StateID: s.StateID, Seq: s.Seq, Items: s.Resources, Grants: s.Grants, AttachedBy: s.AttachedBy}, ok
}

func (r managerResources) Share(id string) (protocol.Share, bool) { return r.m.Share(id) }
func (r managerResources) OnSharesChanged(f func())               { r.m.OnSharesChanged(f) }

func (r managerResources) RevokeShares(ids []string, cpNow time.Time) error {
	return r.m.RevokeShares(ids, cpNow)
}

func (r managerResources) Changed() <-chan struct{}     { return r.m.Changes() }
func (r managerResources) Exists(ref protocol.Ref) bool { return r.m.ResourceExists(ref) }
func (r managerResources) Named(ref protocol.Ref) bool  { return r.m.ResourceNamed(ref) }

func (r managerResources) Replay(p protocol.Principal, key string, h [32]byte, res protocol.Ref) bool {
	return r.m.OperationReplay(p, key, h, res)
}

func (r managerResources) SetOrigins(suffix string, port int) error {
	return r.m.SetOrigins(resources.Origins{Suffix: suffix, Port: port})
}

func (r managerResources) HelloAck(epoch uint64) error { return r.m.HelloAck(epoch) }

func (r managerResources) PolicyRevoke(epoch uint64, ids []string, cpNow time.Time) error {
	return r.m.PolicyRevoke(epoch, ids, cpNow)
}

func (r managerResources) OpenTerminalStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, mode AttachMode, cols, rows uint16, copies bool) (TerminalStream, error) {
	s, err := r.m.OpenTerminalStream(ctx, l, ref, provider.AttachMode(mode), cols, rows, copies)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (r managerResources) OpenAppStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref) (AppUpstream, error) {
	// No client address is passed, so the upstream never sees an
	// X-Forwarded-For (ADR-0004 implementation notes C4).
	u, err := r.m.OpenAppStream(ctx, l, ref, netip.Addr{})
	if err != nil {
		return nil, err
	}
	return u, nil
}

func (r managerResources) ApplyOperation(ctx context.Context, op protocol.VerifiedOperation, version int, requestID string, accepted func(wire.OperationResult)) wire.OperationResult {
	o := r.m.ApplyOperation(ctx, op, version, func(o resources.Outcome) {
		if accepted != nil {
			accepted(o.Result(requestID))
		}
	})
	return o.Result(requestID)
}
