// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"bytes"
	"slices"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
)

// What happened to a lock that its owner is told of.
const (
	TurnedOn       = "lock_on"
	TurnedOff      = "lock_off"
	PasskeyAdded   = "lock_added"
	PasskeyRemoved = "lock_removed"
)

type Event struct {
	What string
	// By their names: the passkey added or removed, and the one that signed.
	Passkey, By string
	// The signer's own word, which may be false. Zero, they gave none.
	Dated time.Time
	// The head of the state it made, the same on each machine that takes it.
	Head string
}

func (e Event) String() string {
	switch e.What {
	case PasskeyAdded:
		return "passkey " + e.Passkey + " added, signed with passkey " + e.By
	case PasskeyRemoved:
		return "passkey " + e.Passkey + " removed, signed with passkey " + e.By
	case TurnedOff:
		return "turned off, signed with passkey " + e.By
	}
	return "turned on with passkey " + e.By
}

// OnNews sets who is told each time there is news. The gate reads its file whenever it is asked
// anything, so news can come with a connection as well as with the Change itself.
func (g *Gate) OnNews(f func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.onNews = f
	if len(g.news) > 0 {
		go f()
	}
}

func (g *Gate) tell(news []Event) {
	g.news = append(g.news, news...)
	if len(news) > 0 && g.onNews != nil {
		go g.onNews()
	}
}

// News is what happened to the lock since it was last asked for, while the engine ran.
func (g *Gate) News() []Event {
	g.mu.Lock()
	defer g.mu.Unlock()
	n := g.news
	g.news = nil
	return n
}

// since is what c has that was had not. What a machine finds in the lock it was added with is no
// news; what came after that is.
func since(was content, had built, c content, b built) []Event {
	if c.Chain == nil {
		return nil
	}
	from := -1
	switch {
	case was.Joining != nil:
		if want, err := hash32(was.Joining.Head); err == nil {
			from = slices.Index(b.heads, want)
		}
	case was.Chain != nil && was.Chain.LockID == c.Chain.LockID:
		from = len(had.heads) - 1
	case b.state.Locked():
		return []Event{{What: TurnedOn, By: c.Chain.starter(), Head: c.Chain.Head}}
	}
	if from < 0 {
		return nil
	}
	return c.Chain.events(b, from)
}

// events is what the Changes after the first from did. b is this chain, verified.
func (c *chain) events(b built, from int) []Event {
	var out []Event
	var before lock.Trust
	for i, s := range append([]string{c.First}, c.Changes...) {
		if i < from {
			continue
		}
		signed, err := signedOf(s)
		if err != nil {
			return out
		}
		after, err := made(signed)
		if err != nil {
			return out
		}
		if i > from {
			out = append(out, compare(before, after, signed, protocol.EncodeBase64URL(b.heads[i][:]))...)
		}
		before = after
	}
	return out
}

func made(s lock.Signed) (lock.Trust, error) {
	if f, err := lock.DecodeFirst(s.Statement); err == nil {
		return lock.Trust{Locked: true, Passkeys: f.Passkeys}, nil
	}
	return changed(s)
}

func compare(before, after lock.Trust, signed lock.Signed, head string) []Event {
	e := Event{By: signerIn(before.Passkeys, signed), Head: head}
	if c, err := lock.DecodeChangeWithPass(signed.Statement); err == nil {
		e.Dated = time.Unix(int64(c.Pass.IssuedAt), 0)
	}
	var out []Event
	for _, p := range onlyIn(after.Passkeys, before.Passkeys) {
		added := e
		added.What, added.Passkey = PasskeyAdded, p.Name()
		if added.Dated.IsZero() {
			added.Dated = time.Unix(int64(p.AddedAt), 0)
		}
		out = append(out, added)
	}
	for _, p := range onlyIn(before.Passkeys, after.Passkeys) {
		removed := e
		removed.What, removed.Passkey = PasskeyRemoved, p.Name()
		out = append(out, removed)
	}
	if !after.Locked {
		e.What = TurnedOff
		out = append(out, e)
	}
	return out
}

// By name, which is of the key as well as of its ID.
func onlyIn(set, other []lock.Passkey) []lock.Passkey {
	return slices.DeleteFunc(slices.Clone(set), func(p lock.Passkey) bool {
		return slices.ContainsFunc(other, func(q lock.Passkey) bool { return q.Name() == p.Name() })
	})
}

func signerIn(set []lock.Passkey, s lock.Signed) string {
	for _, p := range set {
		if bytes.Equal(p.CredentialID, s.Assertion.CredentialID) {
			return p.Name()
		}
	}
	return ""
}

// starter is the passkey that turned Lock on.
func (c *chain) starter() string {
	signed, err := signedOf(c.First)
	if err != nil {
		return ""
	}
	first, err := lock.DecodeFirst(signed.Statement)
	if err != nil {
		return ""
	}
	return signerIn(first.Passkeys, signed)
}
