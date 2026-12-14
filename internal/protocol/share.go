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

// The control plane can remove a share but never add it: only the owner's share.grant does.
// "Share", so it is never confused with Grant, the verified permit.

type Role string

const (
	RoleTerminalViewer Role = "terminal.viewer"
	RoleTerminalTypist Role = "terminal.typist"
	RoleAppUser        Role = "app.user"
)

var RoleActions = map[Role][]Action{
	RoleTerminalViewer: {ActTerminalView},
	RoleTerminalTypist: {ActTerminalView, ActTerminalAttach},
	RoleAppUser:        {ActAppOpen},
}

func RoleKind(r Role) (Kind, bool) {
	switch r {
	case RoleTerminalViewer, RoleTerminalTypist:
		return KindTerminal, true
	case RoleAppUser:
		return KindApp, true
	}
	return "", false
}

func RoleAllows(r Role, a Action) bool {
	for _, x := range RoleActions[r] {
		if x == a {
			return true
		}
	}
	return false
}

const ShareIDPrefix = "shr_"

const MaxShareLifetime = 90 * 24 * time.Hour

// So that a revoked share's ID can never be added again.
const ShareTombstoneRetention = RevocationRetention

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

type Share struct {
	ID       string
	Subject  string
	Resource Ref
	Role     Role
	NotAfter time.Time // CP time
}

// That the share exists and is not a tombstone is the lookup's to decide.
func (s Share) Admits(subject string, res Ref, act Action, now time.Time) bool {
	kind, ok := RoleKind(s.Role)
	return ok && s.Subject == subject && s.Resource == res && res.Kind == kind &&
		RoleAllows(s.Role, act) && now.Before(s.NotAfter)
}

// Called with a lease's lock held: it must answer from memory, not block, and not call back
// into the verifier.
type ShareStore interface {
	Share(id string) (Share, bool)
}
