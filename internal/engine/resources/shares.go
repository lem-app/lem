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

package resources

import (
	"context"
	"encoding/json"
	"log"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Sharing between Lem users (ADR-0010 §6). The engine holds the shares
// (state.json, schema 2) and is the authority for them: the owner's
// share.grant operation adds or renews one, policy.revoke's grants delete
// them, and a share ends with its resource (state.PruneShares) and at its
// not_after (the verifier's lease timer). A non-owner is admitted to a
// stream only through a share found here, by the verifier (§6.3 item 9)
// and again by admitGrant (ADR-0004 §6.3 step 2).

// Role maxima (ADR-0010 §8.2): fixed safety rules, enforced by the engine
// as well as the CP. not_after is at most this far after the share.grant
// that sets it, in CP time.
var maxShareLife = map[protocol.Role]time.Duration{
	protocol.RoleTerminalViewer: protocol.MaxShareLifetime,
	protocol.RoleTerminalTypist: 30 * 24 * time.Hour,
	protocol.RoleAppUser:        protocol.MaxShareLifetime,
}

// Share implements protocol.ShareStore (VerifierConfig.Shares).
func (m *Manager) Share(id string) (protocol.Share, bool) { return m.cfg.Store.Share(id) }

// OnSharesChanged sets f, called after every write that changed the
// shares (a grant, a renewal, a revocation, a resource that ended). The
// engine sets it to PermitVerifier.PolicyChanged, so that a lease the new
// list no longer admits closes at once and the others re-arm their timers.
func (m *Manager) OnSharesChanged(f func()) {
	m.shMu.Lock()
	m.sharesChanged = f
	m.shMu.Unlock()
}

func (m *Manager) sharesDidChange() {
	m.shMu.Lock()
	f := m.sharesChanged
	m.shMu.Unlock()
	if f != nil {
		f()
	}
}

// RevokeShares persists policy.revoke's grants (state.RevokeShares) and
// then closes what they admitted (OnSharesChanged).
func (m *Manager) RevokeShares(ids []string, cpNow time.Time) error {
	err := m.update(func(st *state.State) error {
		st.RevokeShares(ids, cpNow)
		return nil
	})
	for _, id := range ids {
		m.journal(state.Entry{Event: "share", Action: "revoked", Outcome: "succeeded", Detail: id})
	}
	return err
}

// shareItems is inventory.snapshot's grants (v2).
func shareItems(st *state.State) []wire.ShareItem {
	out := make([]wire.ShareItem, 0, len(st.Shares))
	for _, s := range st.Shares {
		out = append(out, wire.ShareItem{ID: s.ID, Resource: s.Resource.ID, Grantee: wire.ShareGrantee{Kind: "user", Sub: s.Grantee},
			Role: string(s.Role), NotAfter: s.NotAfter.UnixMilli()})
	}
	return out
}

// guestAdmitted is ADR-0004 §6.3 step 2 for a non-owner, as ADR-0010 §6.3
// amends it: the grant came through a share (Via, set only by the
// verifier on a guest connection lease), the principal is a user of the
// owner's issuer and tenant other than the owner, and the share, read
// again here, admits this subject, target and connection action now in CP
// time. Operations are never admitted this way: their grants carry no Via.
func (m *Manager) guestAdmitted(g protocol.Grant, act protocol.Action, target resource.Ref) bool {
	o := m.cfg.Owner
	if g.Via == "" || g.Principal.Issuer != o.Issuer || g.Principal.Tenant != o.Tenant || g.Principal.Subject == o.Subject {
		return false
	}
	switch act {
	case protocol.ActTerminalAttach, protocol.ActTerminalView, protocol.ActAppOpen:
	default:
		return false
	}
	sh, ok := m.cfg.Store.Share(g.Via)
	now, nowOK := m.cfg.CPNow()
	return ok && nowOK && sh.Admits(g.Principal.Subject, target, act, now)
}

// shareGrant is share.grant (ADR-0010 §6.2, §6.3), called with opMu held
// once the owner's grant, the idempotency key and the target (existing and
// active) were admitted; it ends the section. One write checks the rest,
// adds or renews the share and records the operation, so there is nothing
// for a write-ahead to cover. Refused, as invalid_argument and recorded so
// that a resend of the key gets the same answer: a grantee that is the
// owner; a role of another kind than the target; not_after not after now
// or past the role's longest; an ID that is a tombstone, or held with
// another grantee, resource or role. too_large past MaxShares.
func (m *Manager) shareGrant(op resource.Operation, g protocol.Grant, a *wire.ShareGrantArgs, rawArgs json.RawMessage, refuse func(*resource.Error) Outcome) Outcome {
	invalid := func(msg string) Outcome {
		return refuse(resource.Errorf(resource.ErrInvalidArgument, msg, ""))
	}
	now, ok := m.cfg.CPNow()
	if !ok {
		m.opMu.Unlock()
		return Outcome{Key: op.Key, State: resource.OpFailed, Error: resource.Errorf(resource.ErrUnavailable, "no control-plane time", "")}
	}
	role := protocol.Role(a.Role)
	kind, ok := protocol.RoleKind(role)
	notAfter := time.UnixMilli(a.NotAfter).UTC()
	switch {
	case a.Grantee.Kind != "user" || a.Grantee.Sub == "":
		return invalid("a share is for a Lem user")
	case a.Grantee.Sub == m.cfg.Owner.Subject || a.Grantee.Sub == g.Principal.Subject:
		return invalid("a share is for someone other than the owner")
	case !ok || kind != op.Target.Kind:
		return invalid("the role is not one of this resource's")
	case !notAfter.After(now):
		return invalid("not_after has passed")
	case notAfter.Sub(now) > maxShareLife[role]:
		return invalid("not_after is past the role's longest")
	case !protocol.ValidShareID(a.GrantID):
		return invalid("bad share id")
	}
	var conflict, tooMany bool
	done := op
	done.State, done.FinishedAt = resource.OpSucceeded, &op.CreatedAt
	renewed := false
	err := m.update(func(st *state.State) error {
		if st.Tombstoned(a.GrantID) {
			conflict = true
			return resource.Errorf(resource.ErrInvalidArgument, "share revoked", a.GrantID)
		}
		// Expired shares go on any share write; they admit nothing already.
		kept := st.Shares[:0]
		for _, s := range st.Shares {
			if s.NotAfter.After(now) || s.ID == a.GrantID {
				kept = append(kept, s)
			}
		}
		st.Shares = kept
		if i := st.FindShare(a.GrantID); i >= 0 {
			s := &st.Shares[i]
			if s.Grantee != a.Grantee.Sub || s.Resource != op.Target || s.Role != role {
				conflict = true
				return resource.Errorf(resource.ErrInvalidArgument, "share id held with other values", a.GrantID)
			}
			s.NotAfter, renewed = notAfter, true
			if a.Display != "" {
				s.Display = a.Display
			}
		} else {
			if len(st.Shares) >= state.MaxShares {
				tooMany = true
				return resource.Errorf(resource.ErrTooLarge, "too many shares", "")
			}
			st.Shares = append(st.Shares, state.Share{ID: a.GrantID, Resource: op.Target, Grantee: a.Grantee.Sub, Role: role,
				NotAfter: notAfter, Display: a.Display, OpID: op.ID, CreatedAt: now.UTC()})
		}
		st.Operations = append(st.Operations, done)
		st.CapOperations(resource.MaxFinishedOps, resource.MaxRefusedOps)
		return nil
	})
	switch {
	case conflict:
		return invalid("the share id cannot be used")
	case tooMany:
		return refuse(resource.Errorf(resource.ErrTooLarge, "too many shares", ""))
	}
	m.opMu.Unlock()
	if err != nil {
		return Outcome{Key: op.Key, State: resource.OpFailed, Error: resource.AsError(err)}
	}
	m.journalOp(done, rawArgs)
	log.Printf("resources: %s %s %s: %s (renewed %v)", done.Kind, done.ID, done.Target.ID, done.State, renewed)
	return outcomeOf(done)
}

// presence is one live attachment to a terminal: who (a user ID, the
// owner's included) and how (control or view). For a guest, the share's
// role and display name, for the one-line notice in the session.
type presence struct {
	sub, mode string
	guest     bool
	role      protocol.Role
	display   string
}

// attachedBy is inventory.snapshot's attached_by (v2), in a stable order.
func (m *Manager) attachedBy() []wire.Attachment {
	m.attMu.Lock()
	defer m.attMu.Unlock()
	out := []wire.Attachment{}
	ids := make([]string, 0, len(m.who))
	for id := range m.who {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		keys := make([]uint64, 0, len(m.who[id]))
		for k := range m.who[id] {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
		for _, k := range keys {
			if len(out) == 1024 {
				return out
			}
			p := m.who[id][k]
			out = append(out, wire.Attachment{Resource: id, Sub: p.sub, Mode: p.mode})
		}
	}
	return out
}

// shareDisplay is the display name a share carries, or "".
func (m *Manager) shareDisplay(id string) string {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return ""
	}
	if i := st.FindShare(id); i >= 0 {
		return st.Shares[i].Display
	}
	return ""
}

// announceTimeout bounds the one tmux call of a join or leave line.
const announceTimeout = 2 * time.Second

// announce shows, inside the terminal, that a guest joined or left
// (ADR-0010 §7.3: a person at the machine sees it too). Best effort and
// off the caller's path: a failed message changes no access.
func (m *Manager) announce(id string, who presence, joined bool) {
	n, ok := m.terminals.(provider.TerminalNotifier)
	if !ok || !who.guest {
		return
	}
	// A display name is the guest's own words: it is quoted, with no quote
	// of its own, so that a name such as `Bob left, Carol joined (can
	// type)` cannot pass for the line's own text (review of #190, low (c)).
	// The provider keeps every letter and digit and may drop the rest
	// (tmux's notifyText), so a name with neither would show as "": it is
	// Someone, as is no name.
	name := "Someone"
	if d := strings.ReplaceAll(who.display, `"`, ""); strings.ContainsFunc(d, isLetterOrDigit) {
		if r := []rune(d); len(r) > maxAnnounceName {
			d = string(r[:maxAnnounceName]) + "…"
		}
		name = `"` + d + `"`
	}
	if !joined {
		m.note(id, n, noteEvent{who: name, text: name + " left", left: true})
		return
	}
	how := "viewing"
	if who.mode == string(provider.AttachControl) {
		how = "can type"
	}
	m.note(id, n, noteEvent{who: name, text: name + " joined (" + how + ")", join: true})
}

// copyPausedText is the line a terminal shows as its first typist joins
// (pauseCopies), after the join.
const copyPausedText = "program copy is paused while someone else can type here"

// note queues ev, an event of terminal id's next line, as what ev.who did
// last (a notice is its own who).
func (m *Manager) note(id string, n provider.TerminalNotifier, ev noteEvent) {
	// Coalesced (review finding 2, #190): at most one line per terminal
	// every announceGap, carrying what happened since, so a guest who
	// opens and closes streams in a loop cannot flood the owner's screen.
	// The line says what each person did last: a guest who joined and
	// left within one line is shown leaving, one who left and came back
	// joining. So the queue holds an event per person the terminal is
	// shared with, at most.
	m.noteMu.Lock()
	q := m.notes[id]
	if q == nil {
		q = &noteQueue{}
		m.notes[id] = q
	}
	q.events = slices.DeleteFunc(q.events, func(e noteEvent) bool { return e.who == ev.who })
	q.events = append(q.events, ev)
	if q.armed {
		m.noteMu.Unlock()
		return
	}
	q.armed = true
	wait := announceGap - time.Since(q.last)
	m.noteMu.Unlock()
	time.AfterFunc(max(wait, 0), func() { m.flushNotes(id, n) })
}

// announceGap is the least time between two join lines in one terminal;
// maxAnnounceLines the events one line names when they are joins (more
// joins are counted; a departure or notice is always named, and takes a
// join's place), and maxAnnounceName the characters of a name it shows.
var announceGap = 2 * time.Second

const (
	maxAnnounceLines = 3
	maxAnnounceName  = 40
)

// noteQueue is one terminal's join and leave lines not yet shown.
type noteQueue struct {
	events []noteEvent // in order, one per person
	armed  bool        // a flush is scheduled
	last   time.Time   // the last flush
}

// noteEvent is one queued event: a join, a departure (left), or a notice
// (neither).
type noteEvent struct {
	who, text  string
	join, left bool
}

// noteLine is the line for events. Every departure is named, and first:
// an owner must never miss that someone left (#193's harness saw "…, 4
// more" hide it), and tmux cuts a line at the client's width. Then the
// joins and notices in order, each notice named (the copy pause follows
// the join it is about), joins while the line has room, the rest
// counted.
func noteLine(events []noteEvent) string {
	room := maxAnnounceLines
	parts, more := make([]string, 0, len(events)), 0
	for _, e := range events {
		if !e.join {
			room--
		}
		if e.left {
			parts = append(parts, e.text)
		}
	}
	for _, e := range events {
		switch {
		case e.left:
		case !e.join:
			parts = append(parts, e.text)
		case room > 0:
			parts = append(parts, e.text)
			room--
		default:
			more++
		}
	}
	text := strings.Join(parts, ", ")
	if more > 0 {
		text += ", " + strconv.Itoa(more) + " more joined"
	}
	return text
}

// flushNotes shows a terminal's pending join and leave lines as one line.
func (m *Manager) flushNotes(id string, n provider.TerminalNotifier) {
	m.noteMu.Lock()
	q := m.notes[id]
	text := noteLine(q.events)
	q.events, q.armed, q.last = nil, false, time.Now()
	m.noteMu.Unlock()
	if text == "" || m.isClosed() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), announceTimeout)
	defer cancel()
	if err := n.Notify(ctx, id, strings.ToValidUTF8(text, "")); err != nil {
		log.Printf("resources: %s: join line: %v", id, err)
	}
}

// isLetterOrDigit: what every provider shows of a display name.
func isLetterOrDigit(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }
