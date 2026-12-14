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

// coturn's user-quota keys on the username minus its timestamp, so each pool's allocations count
// apart and a hostile shared app takes the Shared pool only. The pool comes from the connection's
// authorisation, never from the client. A handle is an HMAC of the user ID, so it does not reveal it.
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

const (
	MintsPerUser    = 90 // per pool, per MintWindow; creating a resource opens it, so each creation costs one
	MintsPerMachine = 120
	MintWindow      = 10 * time.Minute
)

type Config struct {
	URLs   []string
	Secret string
	TTL    time.Duration
}

// Its value is the store's relay_handles.pool and relay_usage.pool.
type Pool string

const (
	Own    Pool = "own"
	Shared Pool = "shared"
)

var Pools = []Pool{Own, Shared}

func (p Pool) Valid() bool { return p == Own || p == Shared }

var ErrLimited = errors.New("turn: mint limit reached")

type Minter struct {
	cfg        Config
	now        func() time.Time
	perUser    *ratelimit.Window
	perMachine *ratelimit.Window
}

func New(cfg Config, now func() time.Time) *Minter {
	if now == nil {
		now = time.Now
	}
	return &Minter{cfg: cfg, now: now,
		perUser: ratelimit.New(MintsPerUser, MintWindow), perMachine: ratelimit.New(MintsPerMachine, MintWindow)}
}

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

// The mint limit is per user and pool: a shared resource that makes its guest's runtime mint on cue
// spends the guest's shared mints, never those of their own machines.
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
// other use of it.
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

func MeterKey(secret string) []byte { return derive(secret, meterLabel) }

const HandleLen = 16

var handleEncoding = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)

func Handle(secret, userID string) string { return handleOf(handleLabel, secret, userID) }

// Under its own key: without the secret neither handle gives the other.
func SharedHandle(secret, userID string) string { return handleOf(sharedHandleLabel, secret, userID) }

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

func Credential(secret, username string) string {
	mac := hmac.New(sha1.New, []byte(secret))
	mac.Write([]byte(username))
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}
