// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"bytes"
	"encoding/json"
	"errors"
	"maps"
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

	errNoChain = refuse(MachineBehind, "the chain up to this head was not handed over")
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

// A chain waits this long for its next part or its lock.start.
const offerLife = 10 * time.Minute

// offer is the chain of a lock this machine does not have, verified and kept in memory alone. The
// machine is as it was until a browser with a pass starts it at this very head, or, where it was added
// with this lock, until the chain has the head it was added with. So whoever holds a part of the chain
// back holds the start back and gets no machine on an earlier state.
type offer struct {
	chain *chain
	built built
	at    time.Time
}

// goesOn is whether t is the next part of this offer.
func (o *offer) goesOn(t wire.LockTake) bool {
	if o == nil {
		return false
	}
	if len(t.Changes) == 0 {
		return t.Head == o.chain.Head
	}
	signed, err := signedOf(t.Changes[0])
	if err != nil {
		return false
	}
	c, err := changed(signed)
	return err == nil && slices.Contains(o.built.heads, c.Prev)
}

// check builds a chain that came from elsewhere, which must be this account's.
func (g *Gate) check(c *chain) (built, error) {
	b, err := c.build()
	if err != nil {
		return built{}, err
	}
	if b.state.Trust().AccountID != g.cfg.Account {
		return built{}, lock.ErrOtherAccount
	}
	return b, nil
}

func (g *Gate) chainFrom(id [32]byte, t wire.LockTake) (*chain, built, error) {
	c := &chain{LockID: protocol.EncodeBase64URL(id[:]), Genesis: t.Genesis, First: t.First, Changes: append([]string{}, t.Changes...),
		Head: t.Head, Since: g.cfg.Now().Unix()}
	b, err := g.check(c)
	return c, b, err
}

func (g *Gate) takeOffer(t wire.LockTake, refused *string) error {
	if t.First != "" {
		signed, err := signedOf(t.First)
		if err != nil {
			return err
		}
		first, err := lock.DecodeFirst(signed.Statement)
		if err != nil {
			return err
		}
		if slices.Contains(g.content.Ended, protocol.EncodeBase64URL(first.LockID[:])) {
			*refused = refusedEnded
			return nil
		}
		c, b, err := g.chainFrom(first.LockID, t)
		if err != nil {
			return err
		}
		g.offer = &offer{chain: c, built: b}
	} else {
		next, b, err := g.offer.chain.extend(g.offer.built, t, refused)
		if err != nil || *refused != "" {
			return err
		}
		if next != nil {
			g.offer.chain, g.offer.built = next, b
		}
	}
	g.offer.at = g.cfg.Now()
	return nil
}

// Start turns Lock on, at the head the browser signed for and no other: with the chain on offer, or,
// for the browser that has just made the lock, with the signed First it shows as its pass. The pass
// must be good at that head now, with this browser's proof over the operation that asks: a machine
// locked by a pass that does not work, or that nobody holds the key of, would be out of its owner's
// reach.
func (g *Gate) Start(a wire.LockStartArgs, o protocol.OpenedOperation, sealed string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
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
		c := &chain{LockID: a.LockID, Genesis: a.Genesis, Changes: []string{}, Head: a.Head, Since: g.cfg.Now().Unix()}
		if kept := g.offer; kept != nil && kept.chain.LockID == a.LockID && kept.chain.Head == a.Head {
			c.First, c.Changes = kept.chain.First, kept.chain.Changes
		} else if _, err := lock.DecodeFirst(s.pass.Statement); err == nil {
			first, err := s.pass.Encode()
			if err != nil {
				return refuse(PassRequired, err.Error())
			}
			c.First = protocol.EncodeBase64URL(first)
		} else {
			return errNoChain
		}
		b, err := g.check(c)
		if errors.Is(err, lock.ErrHead) {
			// The First alone, and the browser holds more.
			return errNoChain
		}
		if err != nil {
			return errors.Join(ErrNotGood, err)
		}
		if !b.state.Locked() {
			return errors.Join(ErrNotGood, lock.ErrNotLocked)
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
		if g.heard == nil {
			// So that the engine, if it stops right after, finds this lock new.
			g.begin(toldTo{})
		}
		if err := g.commit(next); err != nil {
			return err
		}
		g.offer = nil
		return nil
	})
}

// Why Changes were not taken.
const (
	refusedFork = "fork"
	// One before is missing, or, for a machine that joins, the head it was added with is not there yet.
	refusedGap = "gap"
	refusedBad = "refused"
	// This lock was turned off here, or taken off at the machine, and does not start again.
	refusedEnded = "ended"
)

// Take takes Changes the machine missed, all or none, and says why not. Each counts by the passkey
// that signed it, so whoever hands them over needs no pass: somebody whose own is over must still
// be able to bring the removal of a stolen passkey. A roster in t is TakeAll's.
func (g *Gate) Take(t wire.LockTake) (refused string) {
	return g.take(t, func() bool { return true })
}

// TakeAll is Take, and then takes the roster that t brings. Where the Changes were refused it is not looked
// at, and rosterRefused is empty too.
func (g *Gate) TakeAll(t wire.LockTake) (refused, rosterRefused string) {
	if refused = g.Take(t); refused != "" || t.Roster == "" {
		return refused, ""
	}
	return "", g.TakeRoster(t.Roster)
}

// TakeCopy takes them from the control plane's copy, which is asked for nothing: only for the lock this
// machine is on or was added with, and with Lock off none at all, not even as a chain on offer.
func (g *Gate) TakeCopy(m *wire.LockChanges) (refused string) {
	return g.take(wire.LockTake{Head: m.Head, First: m.First, Genesis: m.Genesis, Changes: m.Changes},
		func() bool { return g.on && g.content.lockID() == m.LockID })
}

func (g *Gate) take(t wire.LockTake, wanted func() bool) (refused string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	err := g.change(func() error {
		switch {
		case g.broken != nil:
			refused = string(g.broken.Code)
			return nil
		case !wanted():
			refused = refusedBad
			return nil
		// A machine with Lock off may still keep the chain of a lock that was turned off, so what a
		// part goes on from says which chain it is for.
		case !g.on && (t.First != "" || g.offer.goesOn(t)):
			return g.takeOffer(t, &refused)
		case g.content.Chain == nil && g.content.Joining == nil:
			refused = refusedGap
			return nil
		}
		if err := g.takeChanges(t, &refused); err != nil || refused != "" {
			return err
		}
		return g.takeNamesKey(t.NamesKey)
	})
	return outcome(err, refused)
}

func outcome(err error, refused string) string {
	if errors.Is(err, errWrite) {
		refused = string(Unwritable)
	} else if err != nil && refused == "" {
		refused = refusedBad
	}
	return refused
}

// join is for a machine that has only the lock ID and head it was added with. Each part is checked from
// that ID, so it matters to nobody who brings it. Nothing is written before the head is there: this lock may
// have two true histories, and a machine that kept the one without its head would wait for good.
func (g *Gate) join(t wire.LockTake, refused *string) error {
	id, err := hash32(g.content.Joining.LockID)
	if err != nil {
		return err
	}
	want, err := hash32(g.content.Joining.Head)
	if err != nil {
		return err
	}
	var next *chain
	var b built
	if t.First != "" {
		if next, b, err = g.chainFrom(id, t); err != nil {
			return err
		}
	} else {
		if g.offer == nil || g.offer.chain.LockID != g.content.Joining.LockID {
			*refused = refusedGap
			return nil
		}
		if next, b, err = g.offer.chain.extend(g.offer.built, t, refused); err != nil || *refused != "" {
			return err
		}
		if next == nil {
			next, b = g.offer.chain, g.offer.built
		}
	}
	if !slices.Contains(b.heads, want) {
		g.offer = &offer{chain: next, built: b, at: g.cfg.Now()}
		*refused = refusedGap
		return nil
	}
	c := g.content
	c.Chain, c.Joining = next, nil
	c.Ended = slices.Clone(c.Ended)
	if !b.state.Locked() {
		c.end(c.Chain.LockID)
	}
	if err := g.commit(c); err != nil {
		return err
	}
	g.offer = nil
	return nil
}

// extend is the chain with the Changes in t after it, or nil when it has them all.
func (c *chain) extend(b built, t wire.LockTake, refused *string) (*chain, built, error) {
	head, err := hash32(t.Head)
	if err != nil {
		return nil, built{}, err
	}
	next := *c
	next.Changes, next.Head = slices.Clone(c.Changes), t.Head
	var run []lock.Signed
	after := built{heads: slices.Clone(b.heads[:len(b.heads)-1])}
	for _, s := range t.Changes {
		signed, err := signedOf(s)
		if err != nil {
			return nil, built{}, err
		}
		change, err := changed(signed)
		if err != nil {
			return nil, built{}, err
		}
		if len(run) == 0 && change.Prev != b.head() {
			i := slices.Index(b.heads, change.Prev)
			if i < 0 {
				*refused = refusedGap
				return nil, built{}, nil
			}
			if mine, err := signedOf(c.Changes[i]); err != nil || !bytes.Equal(mine.Statement, signed.Statement) {
				*refused = refusedFork
				return nil, built{}, nil
			}
			continue // taken before
		}
		run, next.Changes, after.heads = append(run, signed), append(next.Changes, s), append(after.heads, change.Prev)
	}
	if len(run) == 0 {
		return nil, built{}, nil
	}
	after.heads = append(after.heads, head)
	if after.state, err = b.state.ApplyRun(run, head); err != nil {
		return nil, built{}, err
	}
	return &next, after, nil
}

func (g *Gate) takeChanges(t wire.LockTake, refused *string) error {
	if g.content.Joining != nil {
		return g.join(t, refused)
	}
	next, after, err := g.content.Chain.extend(g.built, t, refused)
	if err != nil || next == nil {
		return err
	}
	was, now := g.built.state.Trust(), after.state.Trust()
	c := g.content
	c.Ended, c.Chain = slices.Clone(c.Ended), next
	// Off makes a new secret too: whoever can ask for it without a pass from now on gets one that
	// opens nothing recorded while Lock was on.
	if !after.state.Locked() {
		c.end(next.LockID)
		c.SecretEpoch, c.NamesKey = g.epoch+1, ""
		c.Roster = ""
	} else if now.Epoch != was.Epoch {
		c.SecretEpoch = g.epoch + 1
		c.endShares()
	}
	if now.NamesKeyID != was.NamesKeyID {
		c.NamesKey = ""
	}
	return g.commit(c)
}

// takeNamesKey keeps the key the state names. Who brings it does not matter, and another is none of
// this lock's: the report then goes without one, and a browser that has it brings it.
func (g *Gate) takeNamesKey(k string) error {
	key, err := hash32(k)
	if err != nil || !g.on || g.shut() != nil || k == g.content.NamesKey {
		return nil
	}
	t := g.built.state.Trust()
	if lock.NamesKeyID(t.LockID, key) != t.NamesKeyID {
		return nil
	}
	c := g.content
	c.NamesKey = k
	return g.commit(c)
}

// Shared records that a share is good from now on: proven under the secret of that epoch, or, with
// Lock off, asked for by the permit as every share was before. epoch is what it was asked under: a
// machine that has since ended its shares does not take it. A machine that never had a lock keeps no
// such list.
//
// A machine's access has no record of ended ones to be refused by: what was asked for before it was taken
// away is refused by the list. Its entry goes with its row instead, this one's too, in every write here.
func (g *Gate) Shared(id string, notAfter int64, epoch uint32) error {
	return g.prove(id, notAfter, 0, epoch, false)
}

// AccessGiven is Shared for a machine's access. seen is the end that had passed when the list took the
// operation: one that passed since may have been reported, and is not undone by what was asked before it.
// A renewal never makes an end earlier.
func (g *Gate) AccessGiven(id string, notAfter, seen int64, epoch uint32, renews bool) error {
	return g.prove(id, notAfter, seen, epoch, renews)
}

func (g *Gate) prove(id string, notAfter, seen int64, epoch uint32, renews bool) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	if g.broken == nil && !g.seen.there {
		return nil
	}
	return g.change(func() error {
		if err := g.shut(); err != nil {
			return err
		}
		goesOn := protocol.ValidMachineGrantID(id) && g.content.Shares[id] == seen
		if epoch != g.epoch || g.gone(id, true) && !goesOn {
			return errShare
		}
		if renews && g.content.Shares[id] >= notAfter && !g.unlisted(id) {
			return nil
		}
		c := g.content
		c.Shares = g.sharesKept()
		c.Shares[id] = notAfter
		g.dropUnlisted(c.Shares)
		if err := g.commit(c); err != nil {
			return err
		}
		if _, ok := g.content.Shares[id]; !ok {
			return errShare
		}
		return nil
	})
}

// ListedBy has listed asked, under the gate's lock, whether the machine's own list has a machine's access:
// it may take no lock that is held while the gate is asked something.
func (g *Gate) ListedBy(listed func(id string) bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.listed = listed
}

func (g *Gate) unlisted(id string) bool {
	return protocol.ValidMachineGrantID(id) && (g.listed == nil || !g.listed(id))
}

func (g *Gate) dropUnlisted(shares map[string]int64) {
	maps.DeleteFunc(shares, func(id string, _ int64) bool { return g.unlisted(id) })
}

// Withdrawn drops the entries of the machines' access that the list no longer has.
func (g *Gate) Withdrawn() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	if g.broken == nil && !g.seen.there {
		return nil
	}
	return g.change(func() error {
		if g.broken != nil {
			return g.broken
		}
		c := g.content
		c.Shares = maps.Clone(c.Shares)
		g.dropUnlisted(c.Shares)
		if len(c.Shares) == len(g.content.Shares) {
			return nil
		}
		return g.commit(c)
	})
}

// ShareListed is whether the lock file has an entry for it, good or not.
func (g *Gate) ShareListed(id string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	_, ok := g.content.Shares[id]
	return ok
}

// ShareLeft is whether the entry has yet to end on this machine's own clock, with Lock on or off.
func (g *Gate) ShareLeft(id string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	return g.cfg.Now().UnixMilli() < g.content.Shares[id]
}

// Over is whether an end has passed on this machine's own clock, which counts while Lock is on.
func (g *Gate) Over(notAfter int64) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	return g.on && g.cfg.Now().UnixMilli() >= notAfter
}

// Passed is the end that access listed to notAfter came to on this machine's own clock, or zero. A write that
// failed can leave the entry's end earlier than the list's, and access ends at the earlier.
func (g *Gate) Passed(id string, notAfter int64) int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	if end, ok := g.content.Shares[id]; ok {
		notAfter = min(notAfter, end)
	}
	if !g.on || g.cfg.Now().UnixMilli() < notAfter {
		return 0
	}
	return notAfter
}

// sharesKept is a copy of the shares without those a day over, for with Lock off a share's end is on the
// control plane's clock.
func (g *Gate) sharesKept() map[string]int64 {
	over := g.cfg.Now().Add(-24 * time.Hour).UnixMilli()
	kept := maps.Clone(g.content.Shares)
	if kept == nil {
		kept = map[string]int64{}
	}
	maps.DeleteFunc(kept, func(_ string, end int64) bool { return end <= over })
	return kept
}

// Revoke ends shares now, those this machine never had too: the owner's grant of one may be held back,
// and ShareGone refuses it when it comes. With more than are kept, a new secret opens no such grant.
func (g *Gate) Revoke(ids []string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.off() {
		return nil
	}
	return g.change(func() error {
		if g.broken != nil {
			return g.broken
		}
		if !g.on {
			return nil
		}
		now := g.cfg.Now().UnixMilli()
		c := g.content
		c.Shares = g.sharesKept()
		for _, id := range ids {
			if protocol.ValidShareID(id) {
				c.Shares[id] = now
			}
		}
		if len(c.Shares) > maxUsed {
			maps.DeleteFunc(c.Shares, func(_ string, end int64) bool { return end <= now })
			c.SecretEpoch = g.epoch + 1
		}
		return g.commit(c)
	})
}

// ShareGone is whether a share ended here under the lock in force, so that no grant brings it back.
// listed is whether the machine's list of shares has it: the control plane sets the clock for that list,
// and can have a share dropped from it with no revocation.
func (g *Gate) ShareGone(id string, listed bool) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	return g.gone(id, listed)
}

func (g *Gate) gone(id string, listed bool) bool {
	end, ok := g.content.Shares[id]
	return g.on && ok && (!listed || g.cfg.Now().UnixMilli() >= end)
}

// Shorten brings the end of a proven share forward, before the list of shares does; a later end comes
// with Shared, after the list has it. So wherever a write fails or the engine stops, the end here is
// the earlier of the two. The list's own end would not do: the control plane sets the clock for it.
func (g *Gate) Shorten(id string, notAfter int64) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	return g.change(func() error {
		if g.broken != nil {
			return g.broken
		}
		if end, ok := g.content.Shares[id]; !g.on || !ok || end <= notAfter {
			return nil
		}
		c := g.content
		c.Shares = maps.Clone(c.Shares)
		c.Shares[id] = notAfter
		return g.commit(c)
	})
}

// shareRefusal is why nobody comes in on this share now, or nil.
func (g *Gate) shareRefusal(id string) error {
	if g.shut() != nil {
		return errShare
	}
	if !g.seen.there {
		return nil
	}
	end, ok := g.content.Shares[id]
	// The end the owner signed for, by this machine's clock: the control plane says what time its own
	// has, and could keep it from ever getting there.
	if !ok || g.on && g.cfg.Now().UnixMilli() >= end {
		return errShare
	}
	return nil
}

// ShareGood is whether a guest comes in on this share.
func (g *Gate) ShareGood(id string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	return g.shareRefusal(id) == nil
}

// Place is how far this machine has got with its lock, for the control plane's copy. A lock it cannot
// read or write is never none: the copy may be deleted on that word. A roster that has lapsed is said to be
// none, so that whoever has the same one signed anew gives it, and is given it.
func (g *Gate) Place() wire.LockPlace {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	c := g.content
	switch {
	case g.broken != nil:
		return wire.LockPlace{State: wire.LockUnknown}
	case c.Joining != nil:
		return wire.LockPlace{State: wire.LockJoining, LockID: c.Joining.LockID, Head: c.Joining.Head, Roster: &wire.RosterPlace{}}
	case c.Chain == nil:
		return wire.LockPlace{State: wire.LockNone, Roster: &wire.RosterPlace{}}
	}
	roster := g.built.roster.good().place()
	at := wire.LockPlace{State: wire.LockOff, LockID: c.Chain.LockID, Head: c.Chain.Head, Seq: len(g.built.heads), Roster: &roster}
	if g.on {
		at.State = wire.LockOn
	}
	return at
}

// CopyAfter is the next part of this machine's own chain for a copy that ends where m says, or nil
// where the chain does not have that state or nothing after it.
func (g *Gate) CopyAfter(m *wire.LockAsk) *wire.LockChanges {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	c, heads := g.content.Chain, g.built.heads
	if g.broken != nil || g.content.Joining != nil || c == nil || c.LockID != m.LockID || m.Seq > len(heads) {
		return nil
	}
	part, next := &wire.LockChanges{LockID: c.LockID, Changes: []string{}}, m.Seq
	if m.Seq == 0 {
		part.First, part.Genesis, part.Head, next = c.First, c.Genesis, protocol.EncodeBase64URL(heads[0][:]), 1
	} else if protocol.EncodeBase64URL(heads[m.Seq-1][:]) != m.Head {
		return nil
	}
	for next < len(heads) && part.Add(c.Changes[next-1], protocol.EncodeBase64URL(heads[next][:])) {
		next++
	}
	if next == m.Seq {
		return nil
	}
	return part
}

// What fits a lock.result with its seal, in base64url twice.
const maxReport = 66 << 10

// MachineAccess is both of the machine's lists of machines.
type MachineAccess struct {
	Grants []wire.LockMachineGrant
	Links  []wire.LockMachineLink
}

// Report is what the machine holds, from the Change after sequence number from, and who its shares let
// in: nil shares are ones it could not read, which is not to have none.
// names adds what a dashboard from before a lock's names would refuse the report for. machines is likewise
// for a browser that asks for it, and nil for any other or where the machine could not read it.
func (g *Gate) Report(from uint32, refused string, shares []wire.LockShare, names bool, machines *MachineAccess, roster RosterAnswer) ([]byte, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	r := wire.LockReport{State: "off", Key: protocol.EncodeBase64URL(g.key.PublicKey().Bytes()), Refused: refused, RosterRefused: roster.Refused}
	size := 1024
	if names {
		if err := g.addNames(&r); err != nil {
			return nil, err
		}
	}
	switch c := g.content.Chain; {
	case g.broken != nil && (c == nil || g.broken.Code == Unreadable):
		// Never "off", which a browser believes.
		r.State = string(g.broken.Code)
	case g.content.Joining != nil:
		r.State, r.LockID, r.Head = "joining", g.content.Joining.LockID, g.content.Joining.Head
	case c != nil:
		if g.on {
			r.State = "on"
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
	if roster.Held != nil && g.broken == nil {
		at := g.built.roster.place()
		r.RosterSeq, r.RosterHead = &at.Seq, at.Head
		if !r.More && at.Head != roster.Held.Head {
			r.Roster = g.content.Roster
			size += len(r.Roster)
		}
	}
	if !r.More {
		if err := g.lastPart(&r, size, shares, machines); err != nil {
			return nil, err
		}
		if r.More {
			r.Roster = ""
		}
	}
	b, err := json.Marshal(r)
	if err != nil {
		return nil, err
	}
	return b, wire.ValidateType("lock_report", b)
}

// What this engine reads, whatever its lock is: a browser writes names only for a lock whose machines
// all read them.
func (g *Gate) addNames(r *wire.LockReport) error {
	r.Reads = lock.Version
	key, err := hash32(g.content.NamesKey)
	if err != nil || g.shut() != nil {
		return nil
	}
	b, err := g.secret.WrapLockNames(nil, protocol.OpBinding{CPOrigin: g.box.CPOrigin, MachineID: g.box.MachineID, KeyVersion: g.box.KeyVersion,
		Epoch: g.epoch}, g.built.state.Trust().LockID, key)
	r.NamesKey = protocol.EncodeBase64URL(b)
	return err
}

// lastPart adds what comes once the browser has the whole chain. A part that brings some of the chain
// may leave it to the next. One that brings none has no next, or the browser would ask for ever: there
// the lists are cut and the report says which, what still lets somebody in first.
func (g *Gate) lastPart(r *wire.LockReport, size int, shares []wire.LockShare, machines *MachineAccess) error {
	lists := *r
	var in, ended []row
	add := func(id string, v any, notAfter *int64, over *bool, keep func()) {
		if *over = g.shareRefusal(id) != nil; *over {
			ended = append(ended, row{v, keep})
			return
		}
		// The list has an end of its own, on the control plane's clock.
		if g.on {
			*notAfter = g.content.Shares[id]
		}
		in = append(in, row{v, keep})
	}
	if shares != nil {
		lists.Shares = make([]wire.LockShare, 0, len(shares))
		for _, s := range shares {
			add(s.ID, &s, &s.NotAfter, &s.Ended, func() { lists.Shares = append(lists.Shares, s) })
		}
	}
	if machines != nil {
		lists.MachineGrants = make([]wire.LockMachineGrant, 0, len(machines.Grants))
		for _, m := range machines.Grants {
			add(m.ID, &m, &m.NotAfter, &m.Ended, func() { lists.MachineGrants = append(lists.MachineGrants, m) })
		}
		lists.Links = make([]wire.LockMachineLink, 0, len(machines.Links))
		for _, l := range machines.Links {
			add(l.ID, &l, &l.NotAfter, &l.Ended, func() { lists.Links = append(lists.Links, l) })
		}
	}
	for _, e := range append(in, ended...) {
		b, err := json.Marshal(e.v)
		if err != nil {
			return err
		}
		if size += len(b) + 1; size > maxReport {
			break
		}
		e.keep()
	}
	if size > maxReport && (r.First != "" || len(r.Changes) > 0) {
		r.More = true
		return nil
	}
	*r = lists
	r.SharesCut = len(r.Shares) < len(shares)
	if machines != nil {
		r.MachineGrantsCut, r.LinksCut = len(r.MachineGrants) < len(machines.Grants), len(r.Links) < len(machines.Links)
	}
	return nil
}

type row struct {
	v    any
	keep func()
}

// OpenTake opens Changes sealed to the machine's lock key, on a session of this version.
func (g *Gate) OpenTake(sealed []byte, version int) (wire.LockTake, error) {
	g.mu.Lock()
	key := g.key
	g.mu.Unlock()
	var t wire.LockTake
	b, err := protocol.OpenLockTake(g.box, key, sealed)
	if err != nil {
		return t, err
	}
	if err := wire.ValidateTypeAt("lock_take", version, b); err != nil {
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
	// The latest of what Changes did, oldest first.
	Latest []Event

	// Nil, the machine holds none.
	Roster *RosterStatus

	names *[32]byte
}

// Called is what the owner calls a passkey, or empty.
func (s Status) Called(p lock.Passkey) string {
	if s.names == nil {
		return ""
	}
	return p.Label(s.Trust.LockID, *s.names)
}

const latestShown = 5

// Inspect reads the lock and changes nothing, whatever it finds.
func Inspect(d *devstate.Dir, account string) (Status, error) {
	c, b, _, err := read(d, account)
	if err != nil || c.Chain == nil {
		return Status{On: c.Joining != nil, Joining: c.Joining != nil, Ended: len(c.Ended) > 0}, err
	}
	st := status(c, b)
	st.Latest = c.Chain.events(b, 0)
	st.Latest = st.Latest[max(0, len(st.Latest)-latestShown):]
	return st, nil
}

func status(c content, b built) Status {
	t := b.state.Trust()
	st := Status{Trust: &t, On: c.on(b), Joining: c.Joining != nil, Head: b.head(), Since: time.Unix(c.Chain.Since, 0), By: c.Chain.starter()}
	if key, err := hash32(c.NamesKey); err == nil {
		st.names = &key
	}
	st.Roster = b.roster.status(st)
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
		raw, err := readLock(d)
		// The file may be good, and what is in it that must outlast this, the locks that ended, is not
		// to be written over unread.
		if passing(err) {
			return err
		}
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
		c.NamesKey = ""
		if c.Chain != nil {
			c.end(c.Chain.LockID)
			c.Chain, c.Roster = nil, ""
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
