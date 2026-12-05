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

import (
	"strings"
	"time"
)

// Sharing between Lem users (ADR-0010 §5, §6). A share is a grant the
// engine holds: one resource, one role, one grantee (a Lem user ID), until
// not_after in CP time. It is added only by the owner's share.grant
// operation; the control plane can remove it (policy.revoke grants) but
// never add it. A guest permit names it in grt, and the verifier admits a
// non-owner only through a share it finds in the engine's own list.
//
// "Share" is this package's name for ADR-0010's grant, so that it is never
// confused with Grant, the verified permit of ADR-0004 §6.1.

// Role is a share's role (ADR-0010 §2 item 2). Roles map to actions in
// code (RoleActions); there are no custom roles.
type Role string

const (
	RoleTerminalViewer Role = "terminal.viewer" // "Can view"
	RoleTerminalTypist Role = "terminal.typist" // "Can type"
	RoleAppUser        Role = "app.user"        // "Can use" (phase 1b)
)

// RoleActions is each role's connection actions (ADR-0010 §2 item 2).
var RoleActions = map[Role][]Action{
	RoleTerminalViewer: {ActTerminalView},
	RoleTerminalTypist: {ActTerminalView, ActTerminalAttach},
	RoleAppUser:        {ActAppOpen},
}

// RoleKind is the resource kind a role applies to.
func RoleKind(r Role) (Kind, bool) {
	switch r {
	case RoleTerminalViewer, RoleTerminalTypist:
		return KindTerminal, true
	case RoleAppUser:
		return KindApp, true
	}
	return "", false
}

// RoleAllows reports whether role r includes action a.
func RoleAllows(r Role, a Action) bool {
	for _, x := range RoleActions[r] {
		if x == a {
			return true
		}
	}
	return false
}

// ShareIDPrefix precedes the ULID of a share's ID (shr_<ULID>).
const ShareIDPrefix = "shr_"

// MaxShareLifetime is ADR-0011 §10.1's fixed "longest grant at the engine":
// not_after is at most this far after the operation that set it.
const MaxShareLifetime = 90 * 24 * time.Hour

// ShareTombstoneRetention is how long, in CP time from receipt, the engine
// keeps a revoked share's ID so that it can never be added again (ADR-0010
// §6.2: as for permit_ids, ADR-0002 §10).
const ShareTombstoneRetention = RevocationRetention

// ValidShareID reports whether id is shr_ and an upper-case Crockford ULID.
func ValidShareID(id string) bool {
	u, ok := strings.CutPrefix(id, ShareIDPrefix)
	if !ok || len(u) != 26 || u[0] < '0' || u[0] > '7' {
		return false
	}
	for i := 0; i < len(u); i++ {
		if !strings.ContainsRune(crockford, rune(u[i])) {
			return false
		}
	}
	return true
}

// Share is one engine-held share, as the verifier reads it.
type Share struct {
	ID       string
	Subject  string // the grantee's Lem user ID (the permit's sub)
	Resource Ref
	Role     Role
	NotAfter time.Time // CP time
}

// Admits reports whether s admits a connection permit for subject, res and
// act at CP time now: ADR-0010 §6.3 item 9's steps 2-5 (step 1, that the
// share exists and is not a tombstone, is the lookup that found it).
func (s Share) Admits(subject string, res Ref, act Action, now time.Time) bool {
	kind, ok := RoleKind(s.Role)
	return ok && s.Subject == subject && s.Resource == res && res.Kind == kind &&
		RoleAllows(s.Role, act) && now.Before(s.NotAfter)
}

// ShareStore is the engine's share list, read live. Share returns the
// share with this ID, or false if there is none (never added, revoked, or
// deleted with its resource). It is called with a lease's lock held, so it
// must answer from memory, must not block, and must not call back into the
// verifier.
type ShareStore interface {
	Share(id string) (Share, bool)
}
