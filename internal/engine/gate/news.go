// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"bytes"
	"encoding/json"
	"slices"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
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

// News is what happened to the lock since it was last asked for. It comes again at the next start
// unless Settle says before that it need not, at maxStarts starts in all. That is written before it is
// given, so that an engine which stops while it tells the owner cannot do so without end.
func (g *Gate) News() []Event {
	g.mu.Lock()
	defer g.mu.Unlock()
	n := g.news
	g.news, g.given = nil, g.heard
	if len(n) == 0 || g.told == nil {
		return n
	}
	starts := slices.Clone(g.starts)
	if g.counted {
		starts = starts[:len(starts)-1]
	}
	// A disk that does not take it is no reason to keep the news from the owner.
	_ = g.note(*g.told, append(starts, g.given.Head))
	g.counted = len(g.starts) > len(starts)
	return n
}

// Settle is for when all that News gave has reached the owner, or never will.
func (g *Gate) Settle() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.given == nil || g.told != nil && *g.given == *g.told {
		return nil
	}
	return g.note(*g.given, nil)
}

// toldFile is apart from the lock's own, which an older engine reads strictly.
const toldFile = "lock-told.json"

const maxStarts = 3

// toldTo is how far into a lock its owner has been told.
type toldTo struct {
	LockID string `json:"lock_id"`
	Head   string `json:"head"`
	// That this lock is on is still to be told.
	New bool `json:"new,omitempty"`
}

type toldRecord struct {
	toldTo
	Starts []string `json:"starts,omitempty"`
}

// readTold has none for a file that is not there or cannot be read: the news then begins with what is
// signed from now on. What maxStarts starts have given counts as told.
func readTold(d *devstate.Dir) (*toldTo, []string) {
	raw, err := d.ReadFile(toldFile, 4<<10)
	if err != nil {
		return nil, nil
	}
	var r toldRecord
	if json.Unmarshal(raw, &r) != nil {
		return nil, nil
	}
	if n := len(r.Starts) - maxStarts; n >= 0 {
		return &toldTo{LockID: r.LockID, Head: r.Starts[n]}, r.Starts[n+1:]
	}
	return &r.toldTo, r.Starts
}

func (g *Gate) note(m toldTo, starts []string) error {
	raw, err := json.Marshal(toldRecord{m, starts})
	if err == nil {
		err = g.cfg.Dir.WriteFile(toldFile, raw)
	}
	if err == nil {
		g.told, g.starts, g.counted = &m, starts, false
	}
	return err
}

// begin has the news go on from m. A disk that does not take it now has the next Settle.
func (g *Gate) begin(m toldTo) {
	heard := m
	g.heard = &heard
	_ = g.note(m, nil)
}

// hear finds what the lock just read has that its owner has not been told of. What was in the lock a
// machine was added with is no news; what came after that is.
func (g *Gate) hear(c content, b built) {
	if j := c.Joining; j != nil {
		if at := (toldTo{LockID: j.LockID, Head: j.Head}); g.heard == nil || *g.heard != at {
			g.begin(at)
		}
		return
	}
	if c.Chain == nil {
		return
	}
	now := toldTo{LockID: c.Chain.LockID, Head: c.Chain.Head}
	on := Event{What: TurnedOn, By: c.Chain.starter(), Head: now.Head}
	if g.heard == nil || g.heard.LockID != now.LockID {
		first := g.heard == nil || !b.state.Locked()
		now.New = !first
		g.begin(now)
		g.heard.New = false
		if !first {
			g.tell([]Event{on})
		}
		return
	}
	var news []Event
	if g.heard.New {
		on.Head = g.heard.Head
		news = append(news, on)
	}
	head, err := hash32(g.heard.Head)
	from := slices.Index(b.heads, head)
	if err != nil || from < 0 {
		// An older copy of the file was put back, and what it lacks will be news again.
		from = len(b.heads) - 1
	}
	g.heard = &now
	g.tell(append(news, c.Chain.events(b, from)...))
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
