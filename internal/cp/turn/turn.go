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

// Package turn mints short-lived TURN credentials (ADR-0001 defect 3) in
// coturn's REST form: username "<expiry unix seconds>:<cid>", credential
// base64(HMAC-SHA1(shared secret, username)). coturn is configured with
//
//	use-auth-secret
//	static-auth-secret=<the same secret as the control plane's turn secret>
//	realm=<your realm>
//
// and refuses a username whose expiry has passed.
//
// Credentials are minted only inside an authorised connection: the one
// caller is POST /v1/connections, after authorize() and the permit. There
// is no endpoint that hands them out. Each mint counts against the user
// and against the machine; past either limit the connection is refused.
//
// The credentials reach the resource frame, whose origin app script
// shares (ADR-0003 §7), hence one per connection and short-lived.
package turn

import (
	"crypto/hmac"
	"crypto/sha1" //nolint:gosec // coturn's REST credential is HMAC-SHA1 by definition
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Limits on mints (this implementation's numbers; the ADRs give none).
const (
	MintsPerUser    = 60 // per MintWindow
	MintsPerMachine = 120
	MintWindow      = 10 * time.Minute
)

// Config is the TURN part of the control plane's configuration.
type Config struct {
	// URLs are the ICE server URLs handed out: stun: entries without
	// credentials, turn:/turns: entries with them.
	URLs []string
	// Secret is coturn's static-auth-secret; empty means no TURN.
	Secret string
	// TTL is the credentials' lifetime.
	TTL time.Duration
}

// ErrLimited means the user or machine minted too many credentials.
var ErrLimited = errors.New("turn: mint limit reached")

// Minter mints credentials.
type Minter struct {
	cfg        Config
	now        func() time.Time
	perUser    *ratelimit.Window
	perMachine *ratelimit.Window
}

// New returns a Minter; now nil means time.Now.
func New(cfg Config, now func() time.Time) *Minter {
	if now == nil {
		now = time.Now
	}
	return &Minter{cfg: cfg, now: now,
		perUser: ratelimit.New(MintsPerUser, MintWindow), perMachine: ratelimit.New(MintsPerMachine, MintWindow)}
}

// RelayAvailable reports whether any turn: or turns: URL and a secret are
// configured, so that a relay-only connection can work.
func (m *Minter) RelayAvailable() bool {
	if m.cfg.Secret == "" {
		return false
	}
	for _, u := range m.cfg.URLs {
		if strings.HasPrefix(u, "turn:") || strings.HasPrefix(u, "turns:") {
			return true
		}
	}
	return false
}

// ICEServers returns the servers for one connection: STUN entries as they
// are, TURN entries with a credential for cid that expires after the TTL.
func (m *Minter) ICEServers(userID, machineID, cid string) ([]wire.ICEServer, error) {
	var stun, relay []string
	for _, u := range m.cfg.URLs {
		if strings.HasPrefix(u, "stun:") {
			stun = append(stun, u)
		} else {
			relay = append(relay, u)
		}
	}
	out := []wire.ICEServer{}
	if len(stun) > 0 {
		out = append(out, wire.ICEServer{URLs: stun})
	}
	if len(relay) == 0 || m.cfg.Secret == "" {
		return out, nil
	}
	now := m.now()
	if !m.perUser.Allow(userID, now) || !m.perMachine.Allow(machineID, now) {
		return nil, ErrLimited
	}
	user := fmt.Sprintf("%d:%s", now.Add(m.cfg.TTL).Unix(), cid)
	return append(out, wire.ICEServer{URLs: relay, Username: user, Credential: Credential(m.cfg.Secret, user)}), nil
}

// Credential is coturn's REST credential for username.
func Credential(secret, username string) string {
	mac := hmac.New(sha1.New, []byte(secret))
	mac.Write([]byte(username))
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}
