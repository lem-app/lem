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
// coturn's REST form: username "<expiry unix seconds>:<h>", credential
// base64(HMAC-SHA1(shared secret, username)). coturn is configured with
//
//	use-auth-secret
//	static-auth-secret=<the same secret as the control plane's turn secret>
//	realm=<your realm>
//
// and refuses a username whose expiry has passed (at the allocation; see
// docs/operations/coturn.md).
//
// h is one of the user's two relay handles (ADR-0006 §3.6, stage 1;
// ADR-0015 §8.4, O-11), each the same for all of one user's connections of
// its pool while the secret is: Own for connections to the user's own
// machines, Shared for every connection through a share (to anything shared
// with the user). The CP picks the pool from the connection's
// authorisation, never from anything the client says. coturn's user-quota
// keys on the username minus its numeric timestamp, so it counts each
// pool's allocations on its own: a person holds at most 2 × user-quota,
// and a hostile shared app holding every credential it harvests takes the
// Shared pool only, never what the user's own machines need. Each handle is
// an HMAC of the user ID, not an encoding of it, under its own key: it does
// not reveal the ID, and one cannot be computed from the other, though each
// is a stable pseudonym in cleartext on UDP. Stage 2 (ADR-0006 Appendix C)
// maps h back to the user and pool from a table written at mint; the
// username's format does not change.
//
// Credentials are minted only inside an authorised connection: the one
// caller is POST /v1/connections, after authorize() and the permit. There
// is no endpoint that hands them out. Each mint counts against the user
// and against the machine; past either limit the connection is refused.
//
// The credentials reach the resource frame, whose origin app script
// shares (ADR-0003 §7), hence short-lived and quota'd per user.
package turn

import (
	"crypto/hmac"
	"crypto/sha1" //nolint:gosec // coturn's REST credential is HMAC-SHA1 by definition
	"crypto/sha256"
	"encoding/base32"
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
	MintsPerUser    = 90 // per pool, per MintWindow; creating a resource opens it, so each creation costs one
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

// Pool is which of a user's two relay handles, and allowances, a
// connection's credentials are under (ADR-0015 §8.4): its value is the
// store's relay_handles.pool and relay_usage.pool.
type Pool string

const (
	// Own: connections to resources on the user's own machines.
	Own Pool = "own"
	// Shared: every connection through a share, to a resource someone else
	// shared with the user.
	Shared Pool = "shared"
)

// Pools are the pools, Own first.
var Pools = []Pool{Own, Shared}

// Valid reports whether p is a pool.
func (p Pool) Valid() bool { return p == Own || p == Shared }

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

// ICEServers returns the servers for one of userID's connections: STUN
// entries as they are, TURN entries with a credential for the user's relay
// handle of pool that expires after the TTL. The per-user mint limit is
// per user and pool (PR #250 review S3-2): a shared resource that makes its
// guest's runtime mint on cue spends the guest's shared mints, never those
// of their own machines; the per-machine limit is the machine's.
func (m *Minter) ICEServers(userID, machineID string, pool Pool) ([]wire.ICEServer, error) {
	if !pool.Valid() {
		return nil, fmt.Errorf("turn: no pool %q", pool)
	}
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
	if !m.perUser.Allow(userID+"/"+string(pool), now) || !m.perMachine.Allow(machineID, now) {
		return nil, ErrLimited
	}
	user := fmt.Sprintf("%d:%s", now.Add(m.cfg.TTL).Unix(), PoolHandle(m.cfg.Secret, userID, pool))
	return append(out, wire.ICEServer{URLs: relay, Username: user, Credential: Credential(m.cfg.Secret, user)}), nil
}

// STUN returns the STUN entries alone: what a connection gets when its
// user may not relay (ADR-0006 Appendix C.7), with no credential minted.
func (m *Minter) STUN() []wire.ICEServer {
	var stun []string
	for _, u := range m.cfg.URLs {
		if strings.HasPrefix(u, "stun:") {
			stun = append(stun, u)
		}
	}
	if len(stun) == 0 {
		return []wire.ICEServer{}
	}
	return []wire.ICEServer{{URLs: stun}}
}

// The labels keep each key derived from the TURN secret apart from every
// other use of it (ADR-0006 §3.6, Appendix C).
const (
	handleLabel       = "lem relay handle v1"
	sharedHandleLabel = "lem relay shared handle v1"
	meterLabel        = "lem relay meter v1"
)

func derive(secret, label string) []byte {
	k := hmac.New(sha256.New, []byte(secret))
	k.Write([]byte(label))
	return k.Sum(nil)
}

// MeterKey is K_m, the key the relay meter signs its usage reports with
// (ADR-0006 Appendix C.5): HMAC-SHA256(secret, "lem relay meter v1").
func MeterKey(secret string) []byte { return derive(secret, meterLabel) }

// HandleLen is a relay handle's length: 16 base32 characters, 80 bits.
const HandleLen = 16

var handleEncoding = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)

// Handle is userID's own relay handle under secret (ADR-0006 §3.6): the
// first 16 characters of lower-case base32 of HMAC-SHA256(K, userID), with
// K = HMAC-SHA256(secret, "lem relay handle v1").
func Handle(secret, userID string) string { return handleOf(handleLabel, secret, userID) }

// SharedHandle is userID's relay handle for what is shared with them
// (ADR-0015 §8.4, O-11): as Handle, under its own key
// K_s = HMAC-SHA256(secret, "lem relay shared handle v1"). Without the
// secret neither handle gives the other.
func SharedHandle(secret, userID string) string { return handleOf(sharedHandleLabel, secret, userID) }

// PoolHandle is userID's handle of pool: Handle or SharedHandle.
func PoolHandle(secret, userID string, pool Pool) string {
	if pool == Shared {
		return SharedHandle(secret, userID)
	}
	return Handle(secret, userID)
}

func handleOf(label, secret, userID string) string {
	mac := hmac.New(sha256.New, derive(secret, label))
	mac.Write([]byte(userID))
	return handleEncoding.EncodeToString(mac.Sum(nil))[:HandleLen]
}

// Credential is coturn's REST credential for username.
func Credential(secret, username string) string {
	mac := hmac.New(sha1.New, []byte(secret))
	mac.Write([]byte(username))
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}
