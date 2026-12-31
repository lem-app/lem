// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// coturn's user-quota keys on the username minus its timestamp, so each pool's allocations count
// apart and a hostile shared app takes the Shared pool only, as machines that reach each other take the
// Machines pool. The pool comes from the connection's authorisation, never from the client.
// A handle is an HMAC of the user ID, so it does not reveal it.
package turn

import (
	"crypto/hmac"
	"crypto/sha1" //nolint:gosec // coturn's REST credential is HMAC-SHA1 by definition
	"crypto/sha256"
	"encoding/base32"
	"encoding/base64"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	MintsPerUser    = 90  // per pool but Machines, per MintWindow; creating a resource opens it, so each creation costs one
	MintsPerMachine = 120 // per pool, per MintWindow; in Machines of the machine that asks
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
	Own      Pool = "own"
	Shared   Pool = "shared"
	Machines Pool = "machines"
)

var Pools = []Pool{Own, Shared, Machines}

func (p Pool) Valid() bool { return slices.Contains(Pools, p) }

// A machine asks by itself and not for a user at a browser: its own limit is the one it has.
func (p Pool) limitedByUser() bool { return p != Machines }

var ErrLimited = errors.New("turn: mint limit reached")

type Minter struct {
	cfg        Config
	now        func() time.Time
	perUser    *ratelimit.Window
	perMachine *ratelimit.Window

	mu     sync.Mutex
	issued map[issueKey]issued
	// Every credential in the order minted, which is expiry order as the TTL is one: pruning pops
	// from the front, so no mint walks the whole map.
	order []queued
}

// A credential names only its expiry and the user's pool handle, so a new one per connection gave
// nothing a reused one does not: coturn's quota and the meter key on the handle, and no credential
// can be withdrawn before its expiry. Reuse never extends a credential's life. The machine is in the
// key so an engine is only ever given what was handed out for its own machine: another machine's
// owner cannot read from a shared expiry when this user connected elsewhere.
type issueKey struct {
	user, machine string
	pool          Pool
}

type queued struct {
	key     issueKey
	expires time.Time
}

type issued struct {
	server  wire.ICEServer
	expires time.Time
}

func New(cfg Config, now func() time.Time) *Minter {
	if now == nil {
		now = time.Now
	}
	return &Minter{cfg: cfg, now: now,
		perUser: ratelimit.New(MintsPerUser, MintWindow), perMachine: ratelimit.New(MintsPerMachine, MintWindow),
		issued: map[issueKey]issued{}}
}

// coturn checks the expiry only when an allocation starts, so a credential handed out must outlast
// the longest wait before either end allocates: the handshake, which ends the attempt either way.
// Half the lifetime is kept as well, so a short TTL still leaves room for a slow end.
func (m *Minter) reuseFloor() time.Duration {
	return max(m.cfg.TTL/2, protocol.HandshakeDeadline)
}

// Minted counts the user's new credentials in the pool within the current MintWindow.
func (m *Minter) Minted(userID string, pool Pool) int {
	return m.perUser.Count(userID+"/"+string(pool), m.now())
}

// MintedAt counts the machine's, of whichever user's.
func (m *Minter) MintedAt(machineID string, pool Pool) int {
	return m.perMachine.Count(machineID+"/"+string(pool), m.now())
}

// Held is how many credentials are kept for reuse.
func (m *Minter) Held() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.issued)
}

// MachineLimitedWait is what a caller refused by the machine's limit is told: that window holds
// other people's mints, and when they age out is not the caller's to learn.
const MachineLimitedWait = time.Minute

// LimitedFor is how long until a mint refused with ErrLimited could pass, from the caller's own
// window only.
func (m *Minter) LimitedFor(userID, machineID string, pool Pool) time.Duration {
	now := m.now()
	if !pool.limitedByUser() {
		return m.perMachine.FreeIn(machineID+"/"+string(pool), now)
	}
	if d := m.perUser.FreeIn(userID+"/"+string(pool), now); d > 0 {
		return d
	}
	if m.perMachine.FreeIn(machineID+"/"+string(pool), now) > 0 {
		return MachineLimitedWait
	}
	return 0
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

// The mint limits are per pool: a shared resource that makes its guest's runtime mint on cue spends
// the guest's shared mints, never those of their own machines, and a machine's guests never spend
// its owner's.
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
	key := issueKey{user: userID, machine: machineID, pool: pool}
	m.mu.Lock()
	defer m.mu.Unlock()
	if c, ok := m.issued[key]; ok && c.expires.Sub(now) >= m.reuseFloor() {
		return append(out, wire.ICEServer{URLs: slices.Clone(c.server.URLs), Username: c.server.Username,
			Credential: c.server.Credential}), nil
	}
	// Only a new credential is counted: the limits bound how many exist, not how often one is handed out.
	byUser, byMachine := userID+"/"+string(pool), machineID+"/"+string(pool)
	if pool.limitedByUser() && m.perUser.Exceeded(byUser, now) || m.perMachine.Exceeded(byMachine, now) {
		return nil, ErrLimited
	}
	m.perUser.Add(byUser, now)
	m.perMachine.Add(byMachine, now)
	expires := now.Add(m.cfg.TTL)
	user := fmt.Sprintf("%d:%s", expires.Unix(), PoolHandle(m.cfg.Secret, userID, pool))
	server := wire.ICEServer{URLs: relay, Username: user, Credential: Credential(m.cfg.Secret, user)}
	n := 0
	for n < len(m.order) && !m.order[n].expires.After(now) {
		q := m.order[n]
		if c, ok := m.issued[q.key]; ok && c.expires.Equal(q.expires) {
			delete(m.issued, q.key)
		}
		n++
	}
	clear(m.order[:n])
	m.order = m.order[n:]
	at := time.Unix(expires.Unix(), 0)
	m.issued[key] = issued{server: server, expires: at}
	m.order = append(m.order, queued{key: key, expires: at})
	return append(out, server), nil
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
	handleLabel         = "lem relay handle v1"
	sharedHandleLabel   = "lem relay shared handle v1"
	machinesHandleLabel = "lem relay machines handle v1"
	meterLabel          = "lem relay meter v1"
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

// Each under its own key: without the secret no handle gives another.
func SharedHandle(secret, userID string) string { return handleOf(sharedHandleLabel, secret, userID) }

func MachinesHandle(secret, userID string) string {
	return handleOf(machinesHandleLabel, secret, userID)
}

func PoolHandle(secret, userID string, pool Pool) string {
	switch pool {
	case Shared:
		return SharedHandle(secret, userID)
	case Machines:
		return MachinesHandle(secret, userID)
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
