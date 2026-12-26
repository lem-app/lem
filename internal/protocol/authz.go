// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import "time"

type Kind string

const (
	KindTerminal Kind = "terminal"
	KindApp      Kind = "app"
	KindMachine  Kind = "machine"
)

type Ref struct {
	Kind Kind   `json:"kind"`
	ID   string `json:"id"`
}

type Principal struct{ Issuer, Subject, Tenant string }

type Action string

const (
	ActTerminalCreate   Action = "terminal.create"
	ActTerminalStop     Action = "terminal.stop"
	ActTerminalRename   Action = "terminal.rename"
	ActTerminalAttach   Action = "terminal.attach"
	ActAppCreate        Action = "app.create"
	ActAppDelete        Action = "app.delete"
	ActAppRename        Action = "app.rename"
	ActAppOpen          Action = "app.open"
	ActAppDiscover      Action = "app.discover"
	ActMachineUpdate    Action = "machine.update"
	ActLockStart        Action = "lock.start"
	ActTerminalsRestart Action = "terminals.restart"
	ActTerminalView     Action = "terminal.view"
	// The machine's list of agent sessions, read by its owner, and nothing else.
	ActSessionsList Action = "sessions.list"
	// The only operation that adds or widens access.
	ActShareGrant Action = "share.grant"
	// What an operation permit names: the operation itself is sealed inside the request.
	ActMachineOperate Action = "machine.operate"
	// The same, minted only after a recent sign-in: terminals.restart runs under no other.
	ActMachineOperateRecent Action = "machine.operate_recent"
)

type Scope struct {
	Resource Ref
	Actions  []Action
}

// NotAfter is in control-plane time. Liveness is Lease.Grant's bool, never
// NotAfter against time.Now.
type Grant struct {
	PermitID string
	// Every consumer that admits a non-owner re-checks it against the engine's share list.
	Via         string
	Principal   Principal
	Machine     string
	Scopes      []Scope
	NotAfter    time.Time
	PolicyEpoch uint64
}

type Lease interface {
	Grant() (Grant, bool)
	Done() <-chan struct{}
}

// fp_B is not known until the answer arrives, so ConnectionLease.AcceptAnswer checks it.
type ConnBinding struct {
	CID       string
	LocalFP   Fingerprint
	Transport Transport
}

type Verifier interface {
	ForConnection(evidence []byte, binding ConnBinding) (Lease, error)
	Owner() Principal
}
