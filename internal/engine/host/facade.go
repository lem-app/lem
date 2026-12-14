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

// The resource side admits again with the verifier's own values; every refusal before
// the provider's is resource.NotFound().
type Resources interface {
	Hello(ctx context.Context) HelloInfo
	Snapshot() (inv Inventory, ok bool)
	Changed() <-chan struct{}

	// Runs with verifier locks held: answer from memory, never block.
	Exists(ref protocol.Ref) bool
	Named(ref protocol.Ref) bool
	Replay(p protocol.Principal, opKey string, reqHash [32]byte, res protocol.Ref) bool

	SetOrigins(suffix string, port int) error
	// Only ever raises the epoch.
	HelloAck(epoch uint64) error
	PolicyRevoke(epoch uint64, permitIDs []string, cpNow time.Time) error

	OpenTerminalStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, mode AttachMode, cols, rows uint16, copies bool) (TerminalStream, error)
	OpenAppStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref) (AppUpstream, error)

	ApplyOperation(ctx context.Context, op protocol.VerifiedOperation, version int, requestID string, accepted func(wire.OperationResult)) wire.OperationResult
}

type TerminalStream interface {
	io.ReadWriteCloser
	Resize(cols, rows uint16)
	Done() <-chan struct{}
	Exit() []byte
}

type AppUpstream interface {
	RoundTrip(req *http.Request) (*http.Response, error)
	DialWebSocket(ctx context.Context, path, rawQuery string, h http.Header) (*websocket.Conn, *http.Response, error)
	Done() <-chan struct{}
	Close() error
}

type HelloInfo struct {
	StateID      string
	InventorySeq uint64
	Degraded     string
	Capabilities []wire.Capability
}

type Inventory struct {
	StateID    string
	Seq        uint64
	Items      []wire.InventoryItem
	Grants     []wire.ShareItem
	AttachedBy []wire.Attachment
}

type Sharer interface {
	protocol.ShareStore
	RevokeShares(ids []string, cpNow time.Time) error
	OnSharesChanged(f func())
}

type AttachMode string

const (
	AttachControl AttachMode = "control"
	AttachView    AttachMode = "view"
)

type StreamType string

const (
	StreamHTTP      StreamType = "http"
	StreamWebSocket StreamType = "websocket"
)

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
	// No client address, so the upstream never sees an X-Forwarded-For.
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
