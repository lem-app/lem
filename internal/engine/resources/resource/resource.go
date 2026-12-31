// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Kind and Ref alias internal/protocol's, so the type the permit verifier returns is the
// type the engine routes on.
package resource

import (
	"encoding/hex"
	"fmt"
	"net/netip"
	"time"

	"github.com/lem-app/lem/internal/protocol"
)

type Kind = protocol.Kind

type Ref = protocol.Ref

const (
	KindTerminal       = protocol.KindTerminal
	KindApp            = protocol.KindApp
	KindService        = protocol.KindService
	KindMachine        = protocol.KindMachine
	KindOperation Kind = "operation"
)

// Creating one more fails too_large, so a snapshot always fits.
const MaxResources = 1000

const Retention = 30 * 24 * time.Hour

// The log exists for idempotency and restart reconciliation; resends arrive within the
// permit's 60 s, and state.json is rewritten on every write. Refused operations are kept only
// so the same key returns the same refusal.
const (
	MaxFinishedOps = 256
	MaxRefusedOps  = 32
)

type Meta struct {
	Ref       Ref       `json:"ref"`
	Label     string    `json:"label"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
	Recovered bool      `json:"recovered,omitempty"`
}

// No argv and no environment: the shell is the passwd login shell, run as [shell, "-l"].
type TerminalSpec struct {
	Cwd  string `json:"cwd,omitempty"` // the resolved path; local only
	Cols uint16 `json:"cols"`
	Rows uint16 `json:"rows"`
}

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

func (s TerminalState) Ended() bool {
	switch s {
	case TermStopped, TermExited, TermLost, TermFailed:
		return true
	}
	return false
}

type TerminalStatus struct {
	State          TerminalState `json:"state"`
	ExitCode       *int          `json:"exit_code,omitempty"`
	Attached       int           `json:"-"`
	LastAttachedAt *time.Time    `json:"last_attached_at,omitempty"`
	Unavailable    bool          `json:"unavailable,omitempty"`
	// It never leaves the machine.
	Local *TerminalLocal `json:"-"`
}

// Never sent.
type TerminalLocal struct {
	Session     string `json:"session"`
	InitialPane string `json:"initial_pane"`
	ServerPID   int    `json:"server_pid"`
	ServerStart int64  `json:"server_start"`
	BootID      string `json:"boot_id"`
}

type UpstreamKind string

const (
	UpstreamLoopback UpstreamKind = "loopback"
)

type Upstream struct {
	Kind UpstreamKind   `json:"kind"`
	Addr netip.AddrPort `json:"addr"` // exactly 127.0.0.1 or ::1, port 1..65535
}

type AppSpec struct {
	Upstream Upstream `json:"upstream"`
}

type AppReachability string

const (
	AppReachable       AppReachability = "reachable"
	AppUnreachable     AppReachability = "unreachable"
	AppForeignListener AppReachability = "foreign_listener"
)

// None requires that no listener row matches.
type ListenerPin struct {
	None bool   `json:"none,omitempty"`
	UID  uint32 `json:"uid"`
}

// Its values must equal the permit actions.
type OpKind string

const (
	OpTerminalCreate OpKind = "terminal.create"
	OpTerminalStop   OpKind = "terminal.stop"
	OpAppCreate      OpKind = "app.create"
	OpAppDelete      OpKind = "app.delete"
	OpTerminalRename OpKind = "terminal.rename"
	OpAppRename      OpKind = "app.rename"
	// The only operation that adds or widens access.
	OpShareGrant OpKind = "share.grant"
	// Not read-only: its titles send one GET / to each of the owner's own listeners.
	OpAppDiscover OpKind = "app.discover"
	// The owner's alone: the engine updates itself to a named release (selfupdate).
	OpMachineUpdate OpKind = "machine.update"
	// The owner's alone: it ends every terminal of the machine.
	OpTerminalsRestart OpKind = "terminals.restart"
	OpServiceCreate    OpKind = "service.create"
	OpServiceDelete    OpKind = "service.delete"
	OpServiceRename    OpKind = "service.rename"
	// The access of the owner's other machines to services here, and this machine's to theirs.
	OpLinkGrant  OpKind = "link.grant"
	OpLinkRenew  OpKind = "link.renew"
	OpLinkRevoke OpKind = "link.revoke"
	OpLinkSet    OpKind = "link.set"
	OpLinkRemove OpKind = "link.remove"
)

func (k OpKind) Action() protocol.Action { return protocol.Action(k) }

func (k OpKind) Links() bool {
	switch k {
	case OpLinkGrant, OpLinkRenew, OpLinkRevoke, OpLinkSet, OpLinkRemove:
		return true
	}
	return false
}

func (k OpKind) Services() bool {
	return k == OpServiceCreate || k == OpServiceDelete || k == OpServiceRename
}

func (k OpKind) Creates() bool {
	return k == OpTerminalCreate || k == OpAppCreate || k == OpServiceCreate
}

func (k OpKind) Renames() bool {
	return k == OpTerminalRename || k == OpAppRename || k == OpServiceRename
}

type OpState string

const (
	OpQueued    OpState = "queued"
	OpRunning   OpState = "running"
	OpSucceeded OpState = "succeeded"
	OpFailed    OpState = "failed"
)

func (s OpState) Finished() bool { return s == OpSucceeded || s == OpFailed }

// RequestHash is persisted but never sent.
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

type Hash [32]byte

func (h Hash) MarshalText() ([]byte, error) { return []byte(hex.EncodeToString(h[:])), nil }

func (h *Hash) UnmarshalText(b []byte) error {
	if len(b) != 64 {
		return fmt.Errorf("request_hash: want 64 hex digits")
	}
	_, err := hex.Decode(h[:], b)
	return err
}

// The operation log is looked up by a person's, so that form never changes.
func PrincipalString(p protocol.Principal) string {
	s := p.Issuer + "|" + p.Subject
	if p.Machine != "" {
		s += "|" + p.Machine
	}
	return s
}
