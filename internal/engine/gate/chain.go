// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var (
	ErrOn    = errors.New("lock: this machine has Lock on")
	ErrEnded = errors.New("lock: this lock was turned off on this machine and does not start again")
	// Lock.Start's own refusals, and a lock of another account.
	ErrNotGood = errors.New("lock: not a lock this machine can start")

	errWrite = errors.New("lock: the machine could not write it")
)

// commit writes the lock, and only then acts on it: what is in memory is read back from what is on
// disk, so a write that failed half way leaves whichever of the two is there. No error is a lock that
// is written and in force.
func (g *Gate) commit(c content) error {
	werr := write(g.cfg.Dir, c)
	if werr == nil && g.afterWrite != nil {
		g.afterWrite()
	}
	if err := errors.Join(werr, g.loadGuarded()); err != nil {
		return errors.Join(errWrite, err)
	}
	if g.broken != nil {
		return errors.Join(errWrite, errors.New(g.broken.Detail))
	}
	return nil
}

// Start turns Lock on. The pass shown is the signed First itself, with this browser's proof over
// the operation that asks, judged against the state it makes: a machine locked by a pass that does
// not work, or that nobody holds the key of, would be out of its owner's reach.
func (g *Gate) Start(a wire.LockStartArgs, o protocol.OpenedOperation, sealed string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.change(func() error {
		switch {
		case g.broken != nil:
			return g.broken
		case g.on:
			return ErrOn
		case slices.Contains(g.content.Ended, a.LockID):
			return ErrEnded
		}
		s, err := g.open(sealed)
		if err != nil {
			return err
		}
		first, err := s.pass.Encode()
		if err != nil {
			return refuse(PassRequired, err.Error())
		}
		c := &chain{LockID: a.LockID, Genesis: a.Genesis, First: protocol.EncodeBase64URL(first), Changes: []string{}, Head: a.Head,
			Since: g.cfg.Now().Unix()}
		b, err := c.build()
		if err != nil {
			return errors.Join(ErrNotGood, err)
		}
		if b.state.Trust().AccountID != g.cfg.Account {
			return errors.Join(ErrNotGood, lock.ErrOtherAccount)
		}
		err = lock.VerifyOperationProof(b.state, s.pass, lock.OperationProof{Machine: g.cfg.Machine, Head: s.head,
			RequestHash: o.RequestHash, Key: o.Key, NotAfter: o.NotAfter}, s.sig, g.cfg.Now())
		if err != nil {
			return refusalOf(err)
		}
		// Before the lock, which is not whole without it.
		if err := (used{Keys: map[string]uint64{}, Floor: g.used.Floor}).write(g.cfg.Dir); err != nil {
			return err
		}
		return g.commit(content{Ended: g.content.Ended, SecretEpoch: g.epoch + 1, Chain: c})
	})
}

// Why Changes were not taken.
const (
	refusedFork = "fork"
	refusedGap  = "gap"
	refusedBad  = "refused"
)

// Take takes Changes the machine missed, all or none, and says why not. Each counts by the passkey
// that signed it, so whoever hands them over needs no pass: somebody whose own is over must still
// be able to bring the removal of a stolen passkey.
func (g *Gate) Take(t wire.LockTake) (refused string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	err := g.change(func() error {
		switch {
		case g.broken != nil:
			refused = string(g.broken.Code)
			return nil
		case g.content.Chain == nil:
			refused = refusedBad
			return nil
		}
		head, err := hash32(t.Head)
		if err != nil {
			return err
		}
		held := g.content.Chain
		next := *held
		next.Changes, next.Head = slices.Clone(held.Changes), t.Head
		var run []lock.Signed
		for _, s := range t.Changes {
			signed, err := signedOf(s)
			if err != nil {
				return err
			}
			change, err := changed(signed)
			if err != nil {
				return err
			}
			if len(run) == 0 && change.Prev != g.built.head() {
				i := slices.Index(g.built.heads, change.Prev)
				if i < 0 {
					refused = refusedGap
					return nil
				}
				if mine, err := signedOf(held.Changes[i]); err != nil || !bytes.Equal(mine.Statement, signed.Statement) {
					refused = refusedFork
					return nil
				}
				continue // taken before
			}
			run, next.Changes = append(run, signed), append(next.Changes, s)
		}
		if len(run) == 0 {
			return nil
		}
		was := g.built.state.Trust()
		after, err := g.built.state.ApplyRun(run, head)
		if err != nil {
			return err
		}
		c := g.content
		c.Ended, c.Chain = slices.Clone(c.Ended), &next
		if !after.Locked() {
			c.end(next.LockID)
		}
		// Off is among them: whoever can ask for the secret without a pass from now on gets one that
		// opens nothing recorded while Lock was on.
		if !after.Locked() || tookAway(was, after.Trust()) {
			c.SecretEpoch = g.epoch + 1
		}
		return g.commit(c)
	})
	if errors.Is(err, errWrite) {
		refused = string(Unwritable)
	} else if err != nil && refused == "" {
		refused = refusedBad
	}
	return refused
}

// Whether anybody who was in may now be out: an epoch raised, or a passkey no longer in the set as
// it was.
func tookAway(was, is lock.Trust) bool {
	if is.Epoch != was.Epoch {
		return true
	}
	for _, p := range was.Passkeys {
		if !slices.ContainsFunc(is.Passkeys, func(q lock.Passkey) bool { return samePasskey(p, q) }) {
			return true
		}
	}
	return false
}

func samePasskey(p, q lock.Passkey) bool {
	return string(p.CredentialID) == string(q.CredentialID) && p.Algorithm == q.Algorithm && string(p.PublicKey) == string(q.PublicKey)
}

// What fits a lock.result with its seal, in base64url twice.
const maxReport = 66 << 10

// Report is what the machine holds, from the Change after sequence number from.
func (g *Gate) Report(from uint32, refused string) ([]byte, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	r := wire.LockReport{State: "off", Key: protocol.EncodeBase64URL(g.key.PublicKey().Bytes()), Refused: refused}
	switch c := g.content.Chain; {
	case g.broken != nil && (c == nil || g.broken.Code == Unreadable):
		// Never "off", which a browser believes.
		r.State = string(g.broken.Code)
	case c != nil:
		if g.on {
			r.State = "on"
		}
		r.LockID, r.Head, r.Seq = c.LockID, c.Head, g.built.state.Trust().Seq
		if from == 0 {
			r.First, r.Genesis, from = c.First, c.Genesis, 1
		}
		size := 1024 + len(r.First) + len(r.Genesis)
		for i := int(from) - 1; i >= 0 && i < len(c.Changes); i++ {
			if size += len(c.Changes[i]) + 3; size > maxReport {
				r.More = true
				break
			}
			r.Changes = append(r.Changes, c.Changes[i])
		}
	}
	b, err := json.Marshal(r)
	if err != nil {
		return nil, err
	}
	return b, wire.ValidateType("lock_report", b)
}

// OpenTake opens Changes sealed to the machine's lock key.
func (g *Gate) OpenTake(sealed []byte) (wire.LockTake, error) {
	g.mu.Lock()
	key := g.key
	g.mu.Unlock()
	var t wire.LockTake
	b, err := protocol.OpenLockTake(g.box, key, sealed)
	if err != nil {
		return t, err
	}
	if err := wire.ValidateType("lock_take", b); err != nil {
		return t, err
	}
	return t, json.Unmarshal(b, &t)
}

// Status is what a person at the machine is shown.
type Status struct {
	// Nil, a machine that never had a lock or has none now.
	Trust *lock.Trust
	On    bool
	Head  [32]byte
	// When this machine took the lock, by its own clock, and the passkey that turned it on.
	Since time.Time
	By    string
}

// Inspect reads the lock and changes nothing, whatever it finds.
func Inspect(d *devstate.Dir, account string) (Status, error) {
	c, b, _, err := read(d, account)
	if err != nil || c.Chain == nil {
		return Status{}, err
	}
	return status(c, b), nil
}

func status(c content, b built) Status {
	t := b.state.Trust()
	st := Status{Trust: &t, On: t.Locked, Head: b.head(), Since: time.Unix(c.Chain.Since, 0)}
	signed, err := signedOf(c.Chain.First)
	if err != nil {
		return st
	}
	if first, err := lock.DecodeFirst(signed.Statement); err == nil {
		for _, p := range first.Passkeys {
			if bytes.Equal(p.CredentialID, signed.Assertion.CredentialID) {
				st.By = p.Name()
			}
		}
	}
	return st
}

// Status is the lock as last read, for the engine's log.
func (g *Gate) Status() Status {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.content.Chain == nil {
		return Status{}
	}
	return status(g.content, g.built)
}

// Forget takes the lock off this machine alone, at the word of a person who is at it: the way back
// in when every passkey is gone or the file is damaged. The lock's ID is kept, so nobody else can
// start it here again, and the operation secret is replaced.
func Forget(d *devstate.Dir) error {
	return guarded(d, func() error {
		raw, err := d.ReadFile(File, maxFile)
		if errors.Is(err, devstate.ErrNotExist) {
			if _, merr := d.ReadFile(markerFile, 64); errors.Is(merr, devstate.ErrNotExist) {
				return nil
			}
		}
		// Of a damaged file, whatever can still be read.
		var f sealedFile
		var c content
		_ = json.Unmarshal(raw, &f)
		_ = json.Unmarshal(f.Content, &c)
		if c.Chain != nil {
			c.end(c.Chain.LockID)
			c.Chain = nil
		}
		c.Ended = slices.DeleteFunc(c.Ended, func(id string) bool { _, err := hash32(id); return err != nil })
		if _, epoch, err := d.MachineSecret(); err == nil {
			c.SecretEpoch = max(c.SecretEpoch, epoch)
		}
		c.SecretEpoch++
		if err := errors.Join(write(d, c), mark(d)); err != nil {
			return err
		}
		_, _, err = d.NewMachineSecret(c.SecretEpoch)
		return err
	})
}
