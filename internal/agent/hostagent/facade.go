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

package hostagent

import (
	"context"
	"time"

	"github.com/lem-app/lem/internal/agent/streamtype"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Resources is what the transport needs from the resource side (ADR-0004
// §4, §6.3, §8, §9): terminals, app routes, durable state and operations
// live behind it. The transport authenticates, verifies permits, admits
// streams and operations against the Grant, and only then calls in.
//
// Every method is called after the corresponding admission step passed,
// except Exists, which is part of admission. None may call back into the
// transport.
type Resources interface {
	// Hello is what hello reports about local state.
	Hello() HelloInfo
	// Snapshot is the current inventory, already reduced to the ADR-0004
	// §9 allowlist: nothing outside wire.InventoryItem leaves the agent.
	Snapshot() Inventory
	// Changed is signalled when the inventory changed; the transport then
	// sends a snapshot, debounced to 1 s. Sends on it must not block.
	Changed() <-chan struct{}

	// Exists reports whether ref names an existing, active resource of
	// that kind (ADR-0002 §8.3 item 8, ADR-0004 §6.3 step 5). It runs with
	// verifier locks held, so it must answer from memory and not block.
	Exists(ref protocol.Ref) bool

	// OpenTerminalStream returns the handler for one admitted terminal
	// stream (ADR-0004 §4.1.3): one attachment, its DAT, FIN and reset. It
	// must not block; the attach itself runs in the handler's OnSYN. An
	// error is a *StreamError with the step-6 code (unavailable, ...).
	OpenTerminalStream(g protocol.Grant, ref protocol.Ref, mode AttachMode) (streamtype.StreamHandler, error)
	// OpenAppStream is the same for one admitted http or websocket stream
	// of an app route (ADR-0004 §4.2).
	OpenAppStream(g protocol.Grant, ref protocol.Ref, typ StreamType) (streamtype.StreamHandler, error)

	// ApplyOperation runs one admitted operation (ADR-0004 §3.4). It
	// reports each state change, accept (queued or running) and finish,
	// through report, which may be called from any goroutine; it may
	// return before the operation finishes. g has passed AdmitOp's checks
	// and op is the verified request document.
	ApplyOperation(ctx context.Context, g protocol.Grant, op Operation, report func(OperationUpdate))
}

// HelloInfo is the local-state part of hello (ADR-0004 §8, §9).
type HelloInfo struct {
	StateID      string // 16 random bytes, base64url
	InventorySeq uint64
	Degraded     string // "", "state_lost" or "newer_schema"
	Capabilities []wire.Capability
}

// Inventory is one inventory.snapshot.
type Inventory struct {
	StateID string
	Seq     uint64
	Items   []wire.InventoryItem
}

// AttachMode is the terminal SYN's mode. The alpha serves control only;
// view is refused with unsupported (ADR-0004 §6.3).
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

// StreamError is the resource side's refusal of an admitted stream: the
// step-6 code that the owner may see (ADR-0004 §6.3, §7).
type StreamError struct{ Code string }

func (e *StreamError) Error() string { return "stream refused: " + e.Code }

// Operation is a verified operation request (ADR-0004 §3.4, §9), built
// only from what PermitVerifier.ForOperationRequest returned and the
// contract's strict decoding of the same bytes. Exactly one of the args
// pointers is set for the *.create kinds; neither for stop and delete.
type Operation struct {
	Key            string
	Kind           protocol.Action
	Target         protocol.Ref // the machine, for *.create
	RequestHash    [32]byte
	TerminalCreate *wire.TerminalCreateArgs
	AppCreate      *wire.AppCreateArgs
}

// OperationUpdate is one state change of an operation. Error.Message is
// fixed text the resource side wrote; there is no detail member, so
// nothing local can leak through it.
type OperationUpdate struct {
	OpID   string // "op_…"
	State  string // queued, running, succeeded, failed
	Target *wire.Ref
	Error  *wire.OpError
}

// PolicyStore is the persisted policy state (ADR-0004 §6.2): the verifier
// reads it, the control channel changes it. Apply and Prune persist
// before the read methods see the change.
type PolicyStore interface {
	protocol.PolicyState
	Apply(epoch uint64, ids []string, notAfter time.Time) (changed bool, err error)
	Prune(now time.Time) error
}
