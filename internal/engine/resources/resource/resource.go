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

// Package resource is the ADR-0004 §3 resource model of the engine:
// kinds, references, terminal and app specs and states, operations, and
// the §7 error taxonomy. Kind and Ref are aliases of internal/protocol's,
// so the type the permit verifier returns is the type the engine routes on.
package resource

import (
	"encoding/hex"
	"fmt"
	"net/netip"
	"time"

	"github.com/lem-app/lem/internal/protocol"
)

// Kind is a resource kind. The kinds a permit can name live in protocol.
type Kind = protocol.Kind

// Ref names one resource, or the machine itself for *.create.
type Ref = protocol.Ref

const (
	KindTerminal       = protocol.KindTerminal
	KindApp            = protocol.KindApp
	KindMachine        = protocol.KindMachine
	KindOperation Kind = "operation"
)

// MaxResources is the inventory snapshot cap (ADR-0004 §9); creating one
// more fails too_large, so a snapshot always fits.
const MaxResources = 1000

// Retention is how long finished operations and ended terminals are kept
// (PLAN decision 9).
const Retention = 30 * 24 * time.Hour

// Operation-log caps, beside Retention (review 1 S4). The log in
// state.json exists for idempotency and restart reconciliation; the
// 30-day history is the journal's. A resend arrives within the operation
// permit's lifetime (60 s) and the control plane's retries, so a few
// hundred finished operations is far more than any resend can reach
// back, while keeping state.json, which is rewritten on every write,
// under about 160 KB. Refused operations (failed before they ran) are
// kept only so that the same key returns the same refusal; 32 is more
// than a dashboard has in flight, and a retry loop with fresh keys can no
// longer grow the file.
const (
	MaxFinishedOps = 256
	MaxRefusedOps  = 32
)

// Meta is the common envelope of every resource row.
type Meta struct {
	Ref       Ref       `json:"ref"`
	Label     string    `json:"label"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
	Recovered bool      `json:"recovered,omitempty"` // adopted after state loss (§8)
}

// TerminalSpec is what terminal.create asks for. There is no argv and no
// environment: the shell is the login shell from the passwd database, run
// as [shell, "-l"] (§3.2).
type TerminalSpec struct {
	Cwd  string `json:"cwd,omitempty"` // the resolved path; local only
	Cols uint16 `json:"cols"`
	Rows uint16 `json:"rows"`
}

// TerminalState is a terminal's lifecycle state (§3.2, §5).
type TerminalState string

const (
	TermStarting TerminalState = "starting"
	TermRunning  TerminalState = "running"
	TermStopping TerminalState = "stopping"
	TermStopped  TerminalState = "stopped"
	TermExited   TerminalState = "exited"
	TermLost     TerminalState = "lost"
	TermFailed   TerminalState = "failed"
)

// Ended reports whether the terminal can never run again.
func (s TerminalState) Ended() bool {
	switch s {
	case TermStopped, TermExited, TermLost, TermFailed:
		return true
	}
	return false
}

// TerminalStatus is a terminal's observed status. Attached is counted
// live by the engine and is not persisted.
type TerminalStatus struct {
	State          TerminalState `json:"state"`
	ExitCode       *int          `json:"exit_code,omitempty"`
	Attached       int           `json:"-"`
	LastAttachedAt *time.Time    `json:"last_attached_at,omitempty"`
	Unavailable    bool          `json:"unavailable,omitempty"`
	// Local is set by a provider when it learns new local facts (Create,
	// Adopt); it never leaves the machine.
	Local *TerminalLocal `json:"-"`
}

// TerminalLocal is what the engine records about a terminal's tmux session
// and never sends: the session name, initial pane, server identity and
// boot ID that the positive-evidence rules (§4.1.2) compare against.
type TerminalLocal struct {
	Session     string `json:"session"`
	InitialPane string `json:"initial_pane"`
	ServerPID   int    `json:"server_pid"`
	ServerStart int64  `json:"server_start"`
	BootID      string `json:"boot_id"`
}

// UpstreamKind is how an app reaches its upstream.
type UpstreamKind string

const (
	UpstreamLoopback UpstreamKind = "loopback"
)

// Upstream is an app route's one fixed upstream.
type Upstream struct {
	Kind UpstreamKind   `json:"kind"`
	Addr netip.AddrPort `json:"addr"` // exactly 127.0.0.1 or ::1, port 1..65535
}

// AppSpec is an app route. The scheme is always http, WebSocket allowed.
type AppSpec struct {
	Upstream Upstream `json:"upstream"`
}

// AppReachability is the last probe result (§3.3).
type AppReachability string

const (
	AppReachable       AppReachability = "reachable"
	AppUnreachable     AppReachability = "unreachable"
	AppForeignListener AppReachability = "foreign_listener"
)

// ListenerPin is the listener UID pinned at app.create (§4.2): a UID, or
// None, which requires that no listener row matches.
type ListenerPin struct {
	None bool   `json:"none,omitempty"`
	UID  uint32 `json:"uid"`
}

// OpKind is an operation kind. Its values equal the permit actions.
type OpKind string

const (
	OpTerminalCreate OpKind = "terminal.create"
	OpTerminalStop   OpKind = "terminal.stop"
	OpAppCreate      OpKind = "app.create"
	OpAppDelete      OpKind = "app.delete"
	OpTerminalRename OpKind = "terminal.rename"
	OpAppRename      OpKind = "app.rename"
	// OpShareGrant adds or renews a share (ADR-0010 §6.2): the owner's
	// alone, the only operation that adds or widens access.
	OpShareGrant OpKind = "share.grant"
	// OpAppDiscover lists the loopback ports the engine could serve as an
	// app (ADR-0004 §4.4): the owner's, never recorded as an operation;
	// it grants nothing. Not read-only: its titles send one GET / to each
	// of the owner's own listeners.
	OpAppDiscover OpKind = "app.discover"
)

// Action is the permit action an operation kind needs (§6.3 step 4).
func (k OpKind) Action() protocol.Action { return protocol.Action(k) }

// Creates reports whether the kind targets the machine and makes a new ID.
func (k OpKind) Creates() bool { return k == OpTerminalCreate || k == OpAppCreate }

// Renames reports whether the kind changes a resource's label and nothing
// else.
func (k OpKind) Renames() bool { return k == OpTerminalRename || k == OpAppRename }

// OpState is an operation's state (§3.4).
type OpState string

const (
	OpQueued    OpState = "queued"
	OpRunning   OpState = "running"
	OpSucceeded OpState = "succeeded"
	OpFailed    OpState = "failed"
)

// Finished reports whether the operation has an outcome.
func (s OpState) Finished() bool { return s == OpSucceeded || s == OpFailed }

// Operation is one mutation (§3.4). RequestHash is the engine's own
// RequestHash of the request bytes; it is persisted but never sent.
type Operation struct {
	ID          string     `json:"id"`
	Key         string     `json:"key"`
	Principal   string     `json:"principal"`
	Kind        OpKind     `json:"kind"`
	Target      Ref        `json:"target"`
	RequestHash Hash       `json:"request_hash"`
	State       OpState    `json:"state"`
	Refused     bool       `json:"refused,omitempty"` // failed before it ran (args, busy, too_large, name_taken)
	Error       *Error     `json:"error,omitempty"`
	CreatedAt   time.Time  `json:"created_at"`
	FinishedAt  *time.Time `json:"finished_at,omitempty"`
}

// Hash is a RequestHash, stored as hex.
type Hash [32]byte

func (h Hash) MarshalText() ([]byte, error) { return []byte(hex.EncodeToString(h[:])), nil }

func (h *Hash) UnmarshalText(b []byte) error {
	if len(b) != 64 {
		return fmt.Errorf("request_hash: want 64 hex digits")
	}
	_, err := hex.Decode(h[:], b)
	return err
}

// PrincipalString is the operation's principal: "<iss>|<sub>".
func PrincipalString(p protocol.Principal) string { return p.Issuer + "|" + p.Subject }
