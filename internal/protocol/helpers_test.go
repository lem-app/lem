// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"testing"
	"time"
)

const vectorDir = "../../protocol"

func readVectorFile(t testing.TB, name string, v any) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(vectorDir, name))
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	if err := json.Unmarshal(b, v); err != nil {
		t.Fatalf("parse %s: %v", name, err)
	}
}

func unhex(t testing.TB, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("bad hex %q: %v", s, err)
	}
	return b
}

func sortedKeys[V any](m map[string]V) []string {
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return ks
}

// Timers fire only from Advance, never inside AfterFunc, and are called
// without the clock's lock held.
type fakeClock struct {
	mu     sync.Mutex
	now    time.Duration
	timers []*fakeTimer
}

type fakeTimer struct {
	at      time.Duration
	f       func()
	stopped bool
}

func (c *fakeClock) Now() time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) AfterFunc(d time.Duration, f func()) func() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeTimer{at: c.now + d, f: f}
	c.timers = append(c.timers, t)
	return func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		was := !t.stopped
		t.stopped = true
		return was
	}
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now += d
	var due []*fakeTimer
	for _, t := range c.timers {
		if !t.stopped && t.at <= c.now {
			t.stopped = true
			due = append(due, t)
		}
	}
	c.mu.Unlock()
	for _, t := range due {
		t.f()
	}
}

type fakePolicy struct {
	mu      sync.Mutex
	max     uint64
	revoked map[string]bool
}

func (p *fakePolicy) PolicyEpochMax() uint64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.max
}

func (p *fakePolicy) Revoked(id string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.revoked[id]
}

func (p *fakePolicy) revoke(epoch uint64, ids ...string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if epoch > p.max {
		p.max = epoch
	}
	for _, id := range ids {
		p.revoked[id] = true
	}
}

// The counters a machine keeps on disk, here in memory: a restart that keeps them is a new
// verifier over the same value.
type memCounters struct {
	mu sync.Mutex
	m  map[DeviceID]OpCounter
}

func newMemCounters() *memCounters { return &memCounters{m: map[DeviceID]OpCounter{}} }

func (c *memCounters) CounterNow(d DeviceID) OpCounter {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.m[d]
}

func (c *memCounters) TakeCounter(d DeviceID, n uint64) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	next, ok := c.m[d].Take(n)
	if ok {
		c.m[d] = next
	}
	return ok
}

// The machine secret of the verifiers under test.
var testSecret = MachineSecret{1, 2, 3, 4, 5, 6, 7, 8}

// A browser and the roster as it holds it; and, as the verifier's Devices, the roster a machine
// pinned: this browser's own unless the test pins another.
type testDevice struct {
	key   *ecdsa.PrivateKey
	pub   []byte
	box   *ecdh.PrivateKey
	a     [32]byte
	id    DeviceID
	head  RosterHead
	chain []RosterEntry
	*PinnedRoster
	forks int
}

func newTestDevice() *testDevice {
	d := newTestKey()
	var root [32]byte
	_, _ = rand.Read(root[:])
	_, _ = rand.Read(d.a[:])
	e, err := NewRosterGenesis(rand.Reader, d.key, d.member().Box, d.a, root)
	if err != nil {
		panic(err)
	}
	head, err := VerifyGenesis(e)
	if err != nil {
		panic(err)
	}
	d.head, d.chain = head, []RosterEntry{e}
	d.Fork = func(uint32, [32]byte, DeviceID) { d.forks++ }
	d.pin(d.chain)
	return d
}

// A key with no roster of its own: a browser before another adds it.
func newTestKey() *testDevice {
	key, pub, err := GenerateP256()
	if err != nil {
		panic(err)
	}
	box, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	return &testDevice{key: key, pub: pub, box: box, id: sha256.Sum256(pub), PinnedRoster: &PinnedRoster{}}
}

// As the roster lists it.
func (d *testDevice) member() RosterDevice {
	return RosterDevice{Sig: [P256PublicKeyLen]byte(d.pub), Box: [P256PublicKeyLen]byte(d.box.PublicKey().Bytes())}
}

// d adds n to its roster; both then hold the longer chain. No machine has seen it yet.
func (d *testDevice) add(n *testDevice) RosterEntry {
	e, err := NewRosterAdd(rand.Reader, d.key, d.head, n.member(), d.a)
	if err != nil {
		panic(err)
	}
	head, err := ExtendRoster(d.head, []RosterEntry{e})
	if err != nil {
		panic(err)
	}
	d.chain, d.head = append(append([]RosterEntry(nil), d.chain...), e), head
	n.chain, n.head, n.a = d.chain, head, d.a
	return e
}

// nil is a machine nobody approved.
func (d *testDevice) pin(chain []RosterEntry) {
	if chain == nil {
		d.Unpin()
		return
	}
	if err := d.Pin(chain); err != nil {
		panic(err)
	}
}

func (d *testDevice) sign(m DeviceProof) DeviceEvidence {
	msg, err := m.Encode()
	if err != nil {
		panic(err)
	}
	sig, err := SignP256(rand.Reader, d.key, msg)
	if err != nil {
		panic(err)
	}
	return DeviceEvidence{Device: m.Device, Signature: sig, RosterSeq: m.RosterSeq, RosterHead: m.RosterHead}
}

// The proof l's connection needs, by the browser its verifier pins.
func proofFor(l *ConnectionLease) DeviceEvidence {
	d := deviceOf(l)
	return d.sign(l.DeviceProof(d.id, d.head))
}

func deviceOf(l *ConnectionLease) *testDevice { return l.v.cfg.Devices.(*testDevice) }
