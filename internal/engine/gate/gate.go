// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package gate decides who comes in to a machine with Lock on, in one place: it holds the
// machine's lock, on disk and in memory, and judges what a browser shows against it. The control
// plane's permit is checked before and beside it and is never enough. With Lock off it lets the
// permit decide, as it did.
//
// The protocol is docs/protocol/lock.md, and what a pass or a proof must be is
// internal/protocol/lock's to say.
package gate

import (
	"crypto/ecdh"
	"errors"
	"os"
	"slices"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
)

type Config struct {
	Dir     *devstate.Dir
	Machine lock.Machine
	// The owner's account: a lock made for another is not this machine's.
	Account string
	// The machine's own public key, which a tab's proof names.
	Key [32]byte
	// The machine's own wall clock, which the control plane does not set.
	Now func() time.Time
}

type Gate struct {
	cfg Config
	box protocol.SecretBinding

	mu      sync.Mutex
	seen    stamp
	content content
	built   built
	on      bool
	// Set, the machine admits nobody.
	broken *Refusal
	// A chain somebody handed over for a lock.start to come. It decides nothing.
	offer *offer
	// What broke may pass, a full disk say, so the next look tries again.
	again bool
	used  used
	news  []Event
	// How far the lock was read into news, how far News gave it, and how far it is on disk as told.
	heard, given, told *toldTo
	// How far each start since then gave it, the oldest first, and whether this one is among them.
	starts  []string
	counted bool
	// Told, on a goroutine of its own, that there is news.
	onNews func()

	secret    protocol.MachineSecret
	epoch     uint32
	key       *ecdh.PrivateKey
	setSecret func(protocol.MachineSecret, uint32)
	// The machines of the owner's account by the control plane's word, while Lock is off.
	network []lock.RosterMachine
	// Whether the machine's list has the machine's access of this ID (ListedBy).
	listed func(id string) bool

	// Runs once a new lock is on disk and before anything acts on it; for tests of a crash there.
	afterWrite func()
	// Runs before a writer waits for its turn; for tests of another that has it first.
	beforeTurn func()
}

// What tells one written File from another without reading it: each write makes a new file.
type stamp struct {
	there bool
	info  os.FileInfo
}

func (g *Gate) stamp() (stamp, error) {
	fi, err := os.Lstat(g.cfg.Dir.Path() + "/" + File)
	if errors.Is(err, os.ErrNotExist) {
		return stamp{}, nil
	}
	return stamp{there: err == nil, info: fi}, err
}

func (s stamp) same(o stamp) bool {
	if s.there != o.there || !s.there {
		return s.there == o.there
	}
	return os.SameFile(s.info, o.info) && s.info.Size() == o.info.Size() && s.info.ModTime().Equal(o.info.ModTime())
}

// Open reads the machine's lock and its operation secret, and replaces the secret if the lock asks
// for a later one. A lock it cannot read is no error here: the engine runs, says so, and admits
// nobody.
func Open(cfg Config) (*Gate, error) {
	g := &Gate{cfg: cfg, box: protocol.SecretBinding{CPOrigin: cfg.Machine.CPOrigin, MachineID: cfg.Machine.MachineID,
		KeyVersion: cfg.Machine.KeyVersion}}
	g.told, g.starts = readTold(cfg.Dir)
	if g.told != nil {
		heard := *g.told
		g.heard = &heard
	}
	if err := g.load(); err != nil {
		return nil, err
	}
	return g, nil
}

// load makes memory follow the disk. Its error is a secret that cannot be had at all; whatever is
// wrong with the lock is g.broken.
func (g *Gate) load() error {
	// A machine that never had a lock gets no file of this package's.
	if at, err := g.stamp(); err == nil && !at.there {
		if _, err := g.cfg.Dir.ReadFile(markerFile, 64); errors.Is(err, devstate.ErrNotExist) {
			g.seen, g.content, g.built, g.on = at, content{}, built{}, false
			g.broken, g.again = nil, false
			return g.follow()
		}
	}
	return guarded(g.cfg.Dir, g.loadGuarded)
}

// fail admits nobody until the disk does what it did not now.
func (g *Gate) fail(err error) {
	g.broken, g.again = &Refusal{Code: Unwritable, Detail: err.Error()}, true
}

// change runs f as the one writer, on the lock as it is on disk at that moment: lem lock off may have
// had its turn while this one waited, and what it took off must not be written back.
func (g *Gate) change(f func() error) error {
	if g.beforeTurn != nil {
		g.beforeTurn()
	}
	return guarded(g.cfg.Dir, func() error {
		if !g.fresh() {
			if err := g.loadGuarded(); err != nil {
				return errors.Join(errWrite, err)
			}
		}
		return f()
	})
}

func (g *Gate) loadGuarded() error {
	// Before the read, so that a write in between is seen next time.
	at, err := g.stamp()
	if err != nil {
		at = stamp{}
	}
	c, b, marked, err := read(g.cfg.Dir, g.cfg.Account)
	if passing(err) {
		// It says nothing about the file, so what is known of the lock stays known.
		g.fail(err)
		return g.follow()
	}
	if err == nil {
		g.hear(c, b)
	}
	g.seen, g.content, g.built = at, c, b
	g.broken, g.again = nil, false
	g.on = err == nil && c.on(b)
	if g.on {
		g.network = nil
	}
	switch {
	case err != nil:
		g.broken = &Refusal{Code: Unreadable, Detail: err.Error()}
	case at.there && !marked:
		if err := mark(g.cfg.Dir); err != nil {
			g.fail(err)
		}
	}
	if g.on {
		// Without the list of what ran, every operation could be a copy of an old one. A new
		// secret opens none of them.
		if g.used, err = readUsed(g.cfg.Dir); passing(err) {
			g.fail(err)
		} else if err != nil {
			raised := g.content
			raised.SecretEpoch = max(raised.SecretEpoch, g.lastEpoch()) + 1
			g.used = used{Keys: map[string]uint64{}}
			// In this order: the list there again is what says the secret was seen to.
			if err := write(g.cfg.Dir, raised); err != nil {
				g.fail(err)
			} else if err := g.used.write(g.cfg.Dir); err != nil {
				g.fail(err)
			} else {
				g.content = raised
			}
			if at, err := g.stamp(); err == nil {
				g.seen = at
			}
		}
	}
	return g.follow()
}

func (g *Gate) lastEpoch() uint32 {
	_, epoch, err := g.cfg.Dir.MachineSecret()
	if err != nil {
		return g.epoch
	}
	return epoch
}

// follow takes up the operation secret the lock asks for. What fails here leaves nobody admitted
// rather than the old secret in use.
func (g *Gate) follow() error {
	s, epoch, err := secretFrom(g.cfg.Dir, g.content.SecretEpoch)
	if err != nil {
		g.fail(err)
		if g.key != nil {
			return nil
		}
		// At the start, the secret from before is enough to say that nobody is let in.
		if s, epoch, err = g.cfg.Dir.MachineSecret(); err != nil {
			return err
		}
	}
	if g.key != nil && epoch == g.epoch && s == g.secret {
		return nil
	}
	key, err := s.LockKey(protocol.OpBinding{CPOrigin: g.box.CPOrigin, MachineID: g.box.MachineID, KeyVersion: g.box.KeyVersion, Epoch: epoch})
	if err != nil {
		return err
	}
	g.secret, g.epoch, g.key = s, epoch, key
	if g.setSecret != nil {
		g.setSecret(s, epoch)
	}
	return nil
}

// Secret is the operation secret now; f is told of each one after it, before anybody is judged
// under it.
func (g *Gate) Secret(f func(protocol.MachineSecret, uint32)) (protocol.MachineSecret, uint32) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.setSecret = f
	return g.secret, g.epoch
}

// sync sees a file that lem lock off, or anybody else, changed under the engine.
func (g *Gate) sync() {
	if g.offer != nil && g.cfg.Now().Sub(g.offer.at) > offerLife {
		g.offer = nil
	}
	if g.fresh() {
		return
	}
	if err := g.load(); err != nil {
		g.fail(err)
	}
}

func (g *Gate) fresh() bool {
	at, err := g.stamp()
	return err == nil && at.same(g.seen) && !g.again
}

// Off is whether the permit alone decides. It is the one way past the rest of this package.
func (g *Gate) Off() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.off()
}

func (g *Gate) off() bool {
	g.sync()
	return g.broken == nil && !g.on
}

// Problem is why this machine admits nobody at all, or nil.
func (g *Gate) Problem() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.problem()
}

func (g *Gate) problem() error {
	if g.broken == nil {
		return nil
	}
	return g.broken
}

// shut is why nobody at all comes in now, or nil.
func (g *Gate) shut() error {
	switch {
	case g.broken != nil:
		return g.broken
	case g.content.Joining != nil:
		return refuse(MachineBehind, "this machine has not seen the lock it was added with")
	}
	return nil
}

// Admission is what a session was let in on. The zero value is the permit alone.
type Admission struct {
	pass *lock.Signed
	// A guest's: the share.
	share string
	// The secret's epoch: a later one ends every session from before it.
	epoch uint32
}

// admit runs verify if what was shown is for the state this machine is in.
func (g *Gate) admit(sealed string, verify func(shown, time.Time) error) (Admission, error) {
	if err := g.shut(); err != nil {
		return Admission{}, err
	}
	s, err := g.open(sealed)
	if err != nil {
		return Admission{}, err
	}
	if s.delegation != nil {
		return Admission{}, refuse(PassRequired, "a tab may only connect")
	}
	if err := g.atHead(s.head); err != nil {
		return Admission{}, err
	}
	if err := refusalOf(verify(s, g.cfg.Now())); err != nil {
		return Admission{}, err
	}
	return Admission{pass: &s.pass, epoch: g.epoch}, nil
}

func (g *Gate) atHead(head [32]byte) error {
	switch {
	case head == g.built.head():
		return nil
	case slices.Contains(g.built.heads, head):
		return refuse(BrowserBehind, "the browser holds an earlier state")
	}
	return refuse(MachineBehind, "the browser holds a state this machine has not seen")
}

// Connection judges the browser at the other end of one connection. p says which, from the
// permit and the certificates this machine checked; its machine and head are filled in here.
// share is the guest's, or "" for the owner.
func (g *Gate) Connection(p lock.ConnectionProof, share, sealed string) (Admission, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	off := g.off()
	if share != "" {
		if err := g.shareRefusal(share); err != nil {
			return Admission{}, err
		}
		return Admission{share: share, epoch: g.epoch}, nil
	}
	if off {
		return Admission{}, nil
	}
	if d, ok := g.openTab(sealed); ok {
		return g.admitTab(d, p)
	}
	return g.admit(sealed, func(s shown, now time.Time) error {
		p.Machine, p.Head = g.cfg.Machine, s.head
		return lock.VerifyConnectionProof(g.built.state, s.pass, p, s.sig, now)
	})
}

// Operation judges one opened operation. It remembers nothing: Take does, once it is to run.
func (g *Gate) Operation(o protocol.OpenedOperation, sealed string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.off() {
		// Turned off since the caller asked, and a request the permit alone admits.
		return nil
	}
	_, err := g.admit(sealed, func(s shown, now time.Time) error {
		return lock.VerifyOperationProof(g.built.state, s.pass, lock.OperationProof{Machine: g.cfg.Machine, Head: s.head,
			RequestHash: o.RequestHash, Key: o.Key, NotAfter: o.NotAfter}, s.sig, now)
	})
	return err
}

// Use puts an operation's key among those that ran, on disk, and says whether it was there. Until
// it returns nil the operation must not run.
func (g *Gate) Use(key string, notAfter uint64) (before bool, err error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.off() {
		return false, nil
	}
	if err := g.shut(); err != nil {
		return false, err
	}
	next, before, err := g.used.take(g.cfg.Account+" "+key, notAfter, g.cfg.Now())
	if err != nil || before {
		return before, err
	}
	if err := next.write(g.cfg.Dir); err != nil {
		return false, err
	}
	g.used = next
	return false, nil
}

// SecretRequest judges who asks for the operation secret: request is the hash of the one-time key
// it is to be sealed to.
func (g *Gate) SecretRequest(request [32]byte, sealed string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.off() {
		return nil
	}
	_, err := g.admit(sealed, func(s shown, now time.Time) error {
		return lock.VerifySecretProof(g.built.state, s.pass, lock.SecretProof{Machine: g.cfg.Machine, Head: s.head, RequestHash: request}, s.sig, now)
	})
	return err
}

// Holds says whether a session let in on a may go on: not past its pass, not into a Lock turned on
// after it, and not over a removal or a new epoch, whoever's pass it was.
func (g *Gate) Holds(a Admission) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	off := g.off()
	if a.share != "" {
		// A share proven again does not bring back the sessions its owner ended.
		if a.epoch < g.content.SharesFrom {
			return errShare
		}
		return g.shareRefusal(a.share)
	}
	if off {
		return nil
	}
	if err := g.shut(); err != nil {
		return err
	}
	if a.pass == nil {
		return refuse(PassRequired, "let in before Lock was on")
	}
	if _, err := g.built.state.VerifyPass(*a.pass, g.cfg.Now()); err != nil {
		return refusalOf(err)
	}
	if a.epoch != g.epoch {
		return refuse(BrowserBehind, "let in before passkeys or passes were taken away")
	}
	return nil
}

// Until is how long a session may go without being asked again: to the end of its pass or its
// share, by the machine's clock as it stands. With Lock off neither ends it.
func (g *Gate) Until(a Admission) (time.Duration, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.off() || a.pass == nil && a.share == "" {
		return 0, false
	}
	now := g.cfg.Now()
	if a.share != "" {
		return time.UnixMilli(g.content.Shares[a.share]).Sub(now), true
	}
	p, err := g.built.state.VerifyPass(*a.pass, now)
	if err != nil {
		return 0, true
	}
	return time.Unix(int64(p.NotAfter), 0).Sub(now), true
}
