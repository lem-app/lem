// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"errors"
	"slices"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type heldRoster struct {
	list   lock.Roster
	head   [32]byte
	signed lock.Signed
	// Why it names nobody now, or nil: a Change in the same epoch may take away the origin it was signed at.
	// Its sequence counts all the same, or an older roster could take its place.
	lapsed error
}

func rosterIn(s string, state lock.State) (*heldRoster, error) {
	if s == "" {
		return nil, nil
	}
	h := &heldRoster{}
	var err error
	if h.signed, err = signedOf(s); err != nil {
		return nil, err
	}
	if h.list, err = lock.DecodeRoster(h.signed.Statement); err != nil {
		return nil, err
	}
	if h.head, err = h.list.Head(); err != nil {
		return nil, err
	}
	_, h.lapsed = state.VerifyRoster(h.signed)
	return h, nil
}

// good is the roster where it names anybody now, and else nil.
func (h *heldRoster) good() *heldRoster {
	if h == nil || h.lapsed != nil {
		return nil
	}
	return h
}

func (h *heldRoster) place() wire.RosterPlace {
	if h == nil {
		return wire.RosterPlace{}
	}
	return wire.RosterPlace{Seq: h.list.Seq, Head: protocol.EncodeBase64URL(h.head[:])}
}

// InNetwork is the machines that the owner's roster names, and none while it counts for nothing. With Lock
// off nobody signs one, and it is the control plane's list.
func (g *Gate) InNetwork() []lock.RosterMachine {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	switch h := g.built.roster.good(); {
	case g.shut() != nil:
		return nil
	case !g.on:
		return slices.Clone(g.network)
	case h != nil:
		return slices.Clone(h.list.Machines)
	}
	return nil
}

// TakeNetwork puts the control plane's list of the account's machines in the place of the one before, and says
// whether it did: where Lock is on, or cannot be read, that list is worth nothing.
func (g *Gate) TakeNetwork(ms []lock.RosterMachine) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.off() {
		return false
	}
	g.network = slices.Clone(ms)
	return true
}

// RosterAfter is this machine's roster for a control plane whose copy has the one m names, or nil where that
// is not an older one of the same lock.
func (g *Gate) RosterAfter(m *wire.LockAsk) *wire.LockRoster {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	h := g.built.roster.good()
	if m.Roster == nil || g.shut() != nil || h == nil || g.content.Chain.LockID != m.LockID || h.list.Seq <= m.Roster.Seq {
		return nil
	}
	return &wire.LockRoster{Roster: g.content.Roster}
}

// RosterAnswer is what a report says of the roster.
type RosterAnswer struct {
	// The one the browser holds, and nil when it asks for none.
	Held *wire.RosterPlace
	// Why the one it brought was not taken.
	Refused string
}

// TakeRoster takes a roster and says why not. It asks for no pass from whoever brings it, as with a Change:
// the passkey that signed it counts.
func (g *Gate) TakeRoster(s string) (refused string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.sync()
	err := g.change(func() error {
		switch {
		case g.broken != nil:
			refused = string(g.broken.Code)
			return nil
		case g.content.Chain == nil:
			refused = refusedGap
			return nil
		}
		return g.takeRoster(s, &refused)
	})
	return outcome(err, refused)
}

func (g *Gate) takeRoster(s string, refused *string) error {
	signed, err := signedOf(s)
	if err != nil {
		return err
	}
	next, err := g.built.state.VerifyRoster(signed)
	if err != nil {
		return err
	}
	if held := g.built.roster; held != nil {
		follows, err := next.Follows(held.list)
		if errors.Is(err, lock.ErrFork) {
			*refused = refusedFork
			return nil
		}
		// The very same list, signed again, mends one that lapsed.
		if err != nil || !follows && held.lapsed == nil {
			return err
		}
	}
	c := g.content
	c.Roster = s
	return g.commit(c)
}

// RosterStatus is the list of the machines in the owner's network, for a person at the machine.
type RosterStatus struct {
	Seq      uint32
	By       string
	Machines []lock.RosterMachine
	// Why it counts for nothing now, or nil.
	Lapsed error
}

func (h *heldRoster) status(st Status) *RosterStatus {
	if h == nil {
		return nil
	}
	return &RosterStatus{Seq: h.list.Seq, By: signerIn(st.Trust.Passkeys, h.signed), Machines: h.list.Machines, Lapsed: h.lapsed}
}
