// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"bytes"
	"encoding/binary"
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
		next := content{Ended: g.content.Ended, SecretEpoch: g.epoch + 1, Chain: c}
		next.endShares()
		return g.commit(next)
	})
}

// Why Changes were not taken.
const (
	refusedFork = "fork"
	refusedGap  = "gap"
	refusedBad  = "refused"
	// The Changes were taken, if any came with it.
	refusedEndorsement = "endorsement"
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
		case g.content.Chain == nil && g.content.Joining == nil:
			refused = refusedBad
			return nil
		}
		if err := g.takeChanges(t, &refused); err != nil || refused != "" {
			return err
		}
		return g.endorse(t.Endorsement, &refused)
	})
	if errors.Is(err, errWrite) {
		refused = string(Unwritable)
	} else if err != nil && refused == "" {
		refused = refusedBad
	}
	return refused
}

// The first part of a chain, for a machine that has only the lock ID and head it was added with.
// Each part is checked from that ID, so it matters to nobody who brings it.
func (g *Gate) join(t wire.LockTake, refused *string) error {
	if t.First == "" {
		*refused = refusedGap
		return nil
	}
	c := g.content
	c.Chain = &chain{LockID: c.Joining.LockID, Genesis: t.Genesis, First: t.First, Changes: append([]string{}, t.Changes...),
		Head: t.Head, Since: g.cfg.Now().Unix()}
	b, err := c.Chain.build()
	if err != nil {
		return err
	}
	if b.state.Trust().AccountID != g.cfg.Account {
		return lock.ErrOtherAccount
	}
	c.Ended = slices.Clone(c.Ended)
	c.arrived(b.heads)
	if !b.state.Locked() {
		c.end(c.Chain.LockID)
	}
	return g.commit(c)
}

// Whether the chain is as long now as the one the machine was added with.
func (c *content) arrived(heads [][32]byte) {
	if c.Joining == nil {
		return
	}
	if want, err := hash32(c.Joining.Head); err == nil && slices.Contains(heads, want) {
		c.Joining = nil
	}
}

func (g *Gate) takeChanges(t wire.LockTake, refused *string) error {
	if g.content.Chain == nil {
		return g.join(t, refused)
	}
	head, err := hash32(t.Head)
	if err != nil {
		return err
	}
	held := g.content.Chain
	next := *held
	next.Changes, next.Head = slices.Clone(held.Changes), t.Head
	var run []lock.Signed
	heads := [][32]byte{head}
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
				*refused = refusedGap
				return nil
			}
			if mine, err := signedOf(held.Changes[i]); err != nil || !bytes.Equal(mine.Statement, signed.Statement) {
				*refused = refusedFork
				return nil
			}
			continue // taken before
		}
		run, next.Changes, heads = append(run, signed), append(next.Changes, s), append(heads, change.Prev)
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
	// Off makes a new secret too: whoever can ask for it without a pass from now on gets one that
	// opens nothing recorded while Lock was on.
	if !after.Locked() {
		c.end(next.LockID)
		c.SecretEpoch = g.epoch + 1
	} else if tookAway(was, after.Trust()) {
		c.SecretEpoch, c.Endorsement = g.epoch+1, ""
		c.endShares()
	}
	c.arrived(heads)
	return g.commit(c)
}

// endorse keeps the word of a browser with a pass that this machine has this key: of several, the one
// that holds the longest. They have no date, so the control plane can bring back an older one that
// is still good, which must not cut the present one short.
func (g *Gate) endorse(e string, refused *string) error {
	if e == "" {
		return nil
	}
	if !g.on || g.shut() != nil {
		*refused = refusedEndorsement
		return nil
	}
	end := g.endorsedUntil(e)
	if end == 0 {
		*refused = refusedEndorsement
		return nil
	}
	if end <= g.endorsedUntil(g.content.Endorsement) {
		return nil
	}
	c := g.content
	c.Endorsement = e
	return g.commit(c)
}

// endorsedUntil is when the pass above an endorsement ends, or 0 if it does not hold now.
func (g *Gate) endorsedUntil(e string) uint64 {
	b, err := protocol.DecodeBase64URL(e)
	if err != nil || lock.VerifyEndorsement(g.built.state, b, g.identity(), g.cfg.Now()) != nil {
		return 0
	}
	// It verified, so it is this tag, and then the pass after its length.
	b = b[len(lock.DomainEndorsed)+1:]
	signed, err := lock.DecodeSigned(b[2 : 2+int(binary.BigEndian.Uint16(b))])
	if err != nil || g.built.taken(signed) != nil {
		return 0
	}
	pass, err := g.built.state.VerifyPass(signed, g.cfg.Now())
	if err != nil {
		return 0
	}
	return pass.NotAfter
}

// Shared records that a share is good from now on: proven under the secret of that epoch, or, with
// Lock off, asked for by the permit as every share was before. epoch is what it was asked under: a
// machine that has since ended its shares does not take it. A machine that never had a lock keeps no
// such list.
func (g *Gate) Shared(id string, notAfter int64, epoch uint32) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	if g.broken == nil && !g.seen.there {
		return nil
	}
	return guarded(g.cfg.Dir, func() error {
		if err := g.shut(); err != nil {
			return err
		}
		if epoch != g.epoch {
			return errShare
		}
		c := g.content
		c.Shares = map[string]int64{id: notAfter}
		// A day over, for the shares' own end is on the control plane's clock.
		over := g.cfg.Now().Add(-24 * time.Hour).UnixMilli()
		for k, end := range g.content.Shares {
			if k != id && end > over {
				c.Shares[k] = end
			}
		}
		return g.commit(c)
	})
}

func (g *Gate) shareGood(id string) bool {
	if !g.seen.there {
		return g.broken == nil
	}
	_, ok := g.content.Shares[id]
	return ok
}

// ShareGood is whether a guest comes in on this share.
func (g *Gate) ShareGood(id string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	return g.shut() == nil && g.shareGood(id)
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

// Report is what the machine holds, from the Change after sequence number from. Of the shares, those
// it ended are named, for the owner to look through and prove again or stop.
func (g *Gate) Report(from uint32, refused string, shares []string) ([]byte, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	r := wire.LockReport{State: "off", Key: protocol.EncodeBase64URL(g.key.PublicKey().Bytes()), Refused: refused}
	size := 1024
	switch c := g.content.Chain; {
	case g.broken != nil && (c == nil || g.broken.Code == Unreadable):
		// Never "off", which a browser believes.
		r.State = string(g.broken.Code)
	case c == nil && g.content.Joining != nil:
		r.State, r.LockID, r.Head = "joining", g.content.Joining.LockID, g.content.Joining.Head
	case c != nil:
		if g.on {
			r.State = "on"
		}
		if g.content.Joining != nil {
			r.State = "joining"
		}
		r.LockID, r.Head, r.Seq = c.LockID, c.Head, g.built.state.Trust().Seq
		if from == 0 {
			r.First, r.Genesis, from = c.First, c.Genesis, 1
		}
		size += len(r.First) + len(r.Genesis)
		for i := int(from) - 1; i >= 0 && i < len(c.Changes); i++ {
			if size += len(c.Changes[i]) + 3; size > maxReport {
				r.More = true
				break
			}
			r.Changes = append(r.Changes, c.Changes[i])
		}
	}
	// Last, and in a part of their own when they do not fit this one.
	if g.shut() == nil && !r.More {
		var ended []string
		for _, id := range shares {
			if !g.shareGood(id) {
				ended = append(ended, id)
			}
		}
		e := g.content.Endorsement
		if e != "" && g.endorsedUntil(e) == 0 {
			e = ""
		}
		if size+len(e)+40*len(ended) > maxReport {
			r.More = true
		} else {
			r.Endorsement, r.SharesEnded = e, ended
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
	// Added with a lock whose chain has not come yet: nobody is let in.
	Joining bool
	// It has no lock now and had one, which was taken off at the machine.
	Ended bool
	Head  [32]byte
	// When this machine took the lock, by its own clock, and the passkey that turned it on.
	Since time.Time
	By    string
}

// Inspect reads the lock and changes nothing, whatever it finds.
func Inspect(d *devstate.Dir, account string) (Status, error) {
	c, b, _, err := read(d, account)
	if err != nil || c.Chain == nil {
		return Status{On: c.Joining != nil, Joining: c.Joining != nil, Ended: len(c.Ended) > 0}, err
	}
	return status(c, b), nil
}

func status(c content, b built) Status {
	t := b.state.Trust()
	st := Status{Trust: &t, On: c.on(b), Joining: c.Joining != nil, Head: b.head(), Since: time.Unix(c.Chain.Since, 0)}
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
		c, uerr := unseal[content](raw)
		if uerr != nil {
			var f sealedFile
			_ = json.Unmarshal(raw, &f)
			_ = json.Unmarshal(f.Content, &c)
		}
		c.Endorsement = ""
		if c.Chain != nil {
			c.end(c.Chain.LockID)
			c.Chain = nil
		}
		if c.Joining != nil {
			c.end(c.Joining.LockID)
			c.Joining = nil
		}
		c.Ended = slices.DeleteFunc(c.Ended, func(id string) bool { _, err := hash32(id); return err != nil })
		if _, epoch, err := d.MachineSecret(); err == nil {
			c.SecretEpoch = max(c.SecretEpoch, epoch)
		}
		c.SecretEpoch++
		if uerr != nil {
			c.endShares()
		}
		if err := errors.Join(write(d, c), mark(d)); err != nil {
			return err
		}
		_, _, err = d.NewMachineSecret(c.SecretEpoch)
		return err
	})
}

// Join is for a machine being added while Lock is on: id and head come from the browser that adds
// it, over the ceremony the control plane cannot alter. From then on nobody comes in until the chain
// has reached that head. An ID turned off here before is taken again, at the word of that browser.
func Join(d *devstate.Dir, id, head [32]byte) error {
	return guarded(d, func() error {
		c, _, _, err := read(d, "")
		if err != nil {
			return err
		}
		if c.Chain != nil {
			return ErrOn
		}
		c.Joining = &joining{LockID: protocol.EncodeBase64URL(id[:]), Head: protocol.EncodeBase64URL(head[:])}
		c.Ended = slices.DeleteFunc(append([]string{}, c.Ended...), func(e string) bool { return e == c.Joining.LockID })
		c.SecretEpoch++
		c.endShares()
		return errors.Join((used{Keys: map[string]uint64{}}).write(d), write(d, c), mark(d))
	})
}
