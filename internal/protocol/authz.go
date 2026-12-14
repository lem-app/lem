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
	ActTerminalCreate Action = "terminal.create"
	ActTerminalStop   Action = "terminal.stop"
	ActTerminalRename Action = "terminal.rename"
	ActTerminalAttach Action = "terminal.attach"
	ActAppCreate      Action = "app.create"
	ActAppDelete      Action = "app.delete"
	ActAppRename      Action = "app.rename"
	ActAppOpen        Action = "app.open"
	ActAppDiscover    Action = "app.discover"
	ActTerminalView   Action = "terminal.view"
	// The only operation that adds or widens access.
	ActShareGrant Action = "share.grant"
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
	ForOperation(evidence []byte, opKey string, reqHash [32]byte) (Grant, error)
	Owner() Principal
}
