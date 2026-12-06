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

// The ADR-0004 §6.1 authorisation contract, which the engine's router
// consumes. ADR-0004 places these in packages authz and resource; they
// live here so that the type the Verifier returns and the type the router
// takes are the same, and the engine's resource package aliases Kind and
// Ref (type Ref = protocol.Ref) and adds its own kinds.

// Kind is a resource kind (ADR-0004 resource.Kind). Only the kinds a
// permit can name are defined here.
type Kind string

const (
	KindTerminal Kind = "terminal"
	KindApp      Kind = "app"
	KindMachine  Kind = "machine" // operation permits only: *.create
)

// Ref names one resource (ADR-0004 resource.Ref).
type Ref struct {
	Kind Kind   `json:"kind"`
	ID   string `json:"id"`
}

// Principal is who a grant acts for. For a permit: {iss, sub, ten}.
type Principal struct{ Issuer, Subject, Tenant string }

// Action is what a scope allows (ADR-0004 §6.1).
type Action string

const (
	ActTerminalCreate Action = "terminal.create" // target: machine
	ActTerminalStop   Action = "terminal.stop"
	ActTerminalRename Action = "terminal.rename"
	ActTerminalAttach Action = "terminal.attach"
	ActAppCreate      Action = "app.create" // target: machine
	ActAppDelete      Action = "app.delete"
	ActAppRename      Action = "app.rename"
	ActAppOpen        Action = "app.open"
	// ActAppDiscover is the owner's app.discover operation (ADR-0004
	// §4.4): it lists the loopback ports the machine could serve, with
	// page titles from one GET / to each own listener, and grants nothing. Target: machine. Only in an owner's
	// operation permit, minted where app.create is.
	ActAppDiscover Action = "app.discover"
	// ActTerminalView is a guest's read-only attachment (ADR-0010 §6.2):
	// only in a guest permit (pv 2), and it admits only a SYN of mode
	// "view".
	ActTerminalView Action = "terminal.view"
	// ActShareGrant is the owner's share.grant operation (ADR-0010 §6.2):
	// the only operation that adds or widens access. Target: the shared
	// resource.
	ActShareGrant Action = "share.grant"
)

// Scope is one resource and the actions allowed on it.
type Scope struct {
	Resource Ref
	Actions  []Action
}

// Grant is a verified permit mapped onto ADR-0004 (ADR-0002 §8.1).
// Since every permit names exactly one resource, Scopes always has exactly
// one entry with exactly one action.
//
// NotAfter is in control-plane time (see CPTime), not the local wall
// clock: for a connection it is the current lease end, for an operation
// the permit's exp plus the clock tolerance. Liveness is decided by
// Lease.Grant's bool, not by comparing NotAfter with time.Now.
type Grant struct {
	PermitID string
	// Via is the share (grt) a guest permit was admitted through, "" for
	// the owner's own permits (ADR-0010 §6.2). Every consumer that admits
	// a non-owner re-checks it against the engine's share list.
	Via         string
	Principal   Principal
	Machine     string
	Scopes      []Scope
	NotAfter    time.Time
	PolicyEpoch uint64
}

// Lease is a connection's grant for as long as it stays valid.
type Lease interface {
	Grant() (Grant, bool)  // false once revoked or expired
	Done() <-chan struct{} // closed on revocation or expiry
}

// ConnBinding is what the host knows about a connection when the
// connection.request arrives (ADR-0002 §9): the message's cid, the host's
// own DTLS fingerprint (fp_H, from a certificate generated before any
// PeerConnection exists) and the transport the unsigned request asked for
// ("" when it named none).
//
// ADR-0002 §8.1 also lists the remote fingerprint here. fp_B is not known
// until the answer arrives, so it is checked by ConnectionLease.AcceptAnswer
// instead (implementation notes).
type ConnBinding struct {
	CID       string
	LocalFP   Fingerprint
	Transport Transport
}

// Verifier is ADR-0004's interface; *PermitVerifier implements it.
type Verifier interface {
	ForConnection(evidence []byte, binding ConnBinding) (Lease, error)
	ForOperation(evidence []byte, opKey string, reqHash [32]byte) (Grant, error)
	Owner() Principal
}
