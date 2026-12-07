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
	"errors"
	"log"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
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
	m.endRevokedGuests()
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

// shareItems is inventory.snapshot's grants (v2), with held (v4; the
// control session drops it below).
func (m *Manager) shareItems(st *state.State) []wire.ShareItem {
	out := make([]wire.ShareItem, 0, len(st.Shares))
	for _, s := range st.Shares {
		it := wire.ShareItem{ID: s.ID, Resource: s.Resource.ID, Grantee: wire.ShareGrantee{Kind: "user", Sub: s.Grantee},
			Role: string(s.Role), NotAfter: s.NotAfter.UnixMilli()}
		if s.Resource.Kind == resource.KindApp && m.isHeld(s.ID) {
			it.Held = wire.HeldListenerChanged
		}
		out = append(out, it)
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
	case protocol.ActTerminalAttach, protocol.ActTerminalView:
	case protocol.ActAppOpen:
		// An app's guest only on a session at version 4 (ADR-0013 §10.1),
		// as the verifier also requires: below it, the controls sharing an
		// app needs are not the session's contract.
		if !m.appSharing() {
			return false
		}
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
	case a.Repin && op.Target.Kind != resource.KindApp:
		return invalid("repin is an app share's only")
	}
	// An app share pins, for its guests, the program serving the app's port
	// now (ADR-0013 §5.2): taken for a new share and a repin, kept by a
	// renewal. An app that is not running, or whose program cannot be
	// told, is not shared: unavailable, retryable and not recorded, so a
	// resend once it runs is answered afresh. Nothing is drawn inside an
	// app, so display is not kept.
	display := a.Display
	var pin *state.ProgramPin
	if op.Target.Kind == resource.KindApp {
		display = ""
		r, err := m.admitResource(op.Target, resource.KindApp)
		if err != nil {
			return invalid("no such app")
		}
		if _, live := m.cfg.Store.Share(a.GrantID); a.Repin || !live {
			p, perr := m.pinFor(r)
			if perr != nil {
				m.opMu.Unlock()
				return Outcome{Key: op.Key, State: resource.OpFailed, Error: perr}
			}
			pin = p
		}
	}
	var conflict, tooMany bool
	done := op
	done.State, done.FinishedAt = resource.OpSucceeded, &op.CreatedAt
	renewed, repinned := false, false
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
		i := st.FindShare(a.GrantID)
		switch {
		case a.Repin:
			// The owner's Continue sharing: only a share held with exactly
			// these values, whose not_after it never changes; anything else
			// changes nothing (it must not add or renew a share).
			if i < 0 || st.Shares[i].Grantee != a.Grantee.Sub || st.Shares[i].Resource != op.Target ||
				st.Shares[i].Role != role || !st.Shares[i].NotAfter.Equal(notAfter) || st.Shares[i].Program == nil {
				conflict = true
				return resource.Errorf(resource.ErrInvalidArgument, "repin names no share held with these values", a.GrantID)
			}
			st.Shares[i].Program, repinned = pin, true
		case i >= 0:
			s := &st.Shares[i]
			if s.Grantee != a.Grantee.Sub || s.Resource != op.Target || s.Role != role {
				conflict = true
				return resource.Errorf(resource.ErrInvalidArgument, "share id held with other values", a.GrantID)
			}
			s.NotAfter, renewed = notAfter, true
			if display != "" {
				s.Display = display
			}
		default:
			if op.Target.Kind == resource.KindApp && pin == nil {
				// Gone since it was read: never an app share without a pin.
				return resource.Errorf(resource.ErrUnavailable, "the share changed: send it again", "")
			}
			if len(st.Shares) >= state.MaxShares {
				tooMany = true
				return resource.Errorf(resource.ErrTooLarge, "too many shares", "")
			}
			st.Shares = append(st.Shares, state.Share{ID: a.GrantID, Resource: op.Target, Grantee: a.Grantee.Sub, Role: role,
				NotAfter: notAfter, Display: display, OpID: op.ID, CreatedAt: now.UTC(), Program: pin})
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
	if repinned {
		// The new pin admits what serves the port now: the hold clears.
		m.setHeld(a.GrantID, op.Target.ID, false)
	}
	m.journalOp(done, rawArgs)
	log.Printf("resources: %s %s %s: %s (renewed %v, repinned %v)", done.Kind, done.ID, done.Target.ID, done.State, renewed, repinned)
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
	// Apps (v4; the control session drops them below): one entry per
	// connection using one.
	for _, a := range m.appAttachedLocked() {
		if len(out) == 1024 {
			return out
		}
		out = append(out, a)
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

// Join lines (ADR-0010 §7.3: a person at the machine sees who is there
// too). Lines are about people, never attachments: one guest may hold
// several attachments (MaxGuestStreams), a typist may also open view
// ones, and two people may show the same name (every unnamed guest is
// Someone; a grantee chooses their own). So what a line says of a guest
// is derived from their live attachments in m.who, keyed by subject, and
// compared with what the owner was last told (review of #198, M1):
//
//   - `"Bob" joined (viewing)`: present, after being gone;
//   - `"Bob" joined (can type)`: holds a can-type attachment, after
//     holding none, whether he was gone or viewing;
//   - `"Bob" now viewing`: views, after being shown able to type; also
//     after a can-type join in the same line, for one who gained and lost
//     a can-type attachment between two lines;
//   - `"Bob" left`: his last attachment closed. Also for one who came and
//     went between two lines;
//   - `"Bob" left (could type)`: the same, for one not shown able to type
//     who held a can-type attachment since the last line (he joined to
//     type, or a viewer gained one, and left before a line showed it).
//
// So the owner is never left believing that someone who can type cannot,
// nor that someone present has left.

// level is what a guest can do in a terminal, from their live
// attachments: nothing (gone), view, or type (a control attachment).
type level int

const (
	gone level = iota
	viewing
	typing
)

// levelLocked is sub's level in terminal id now; attMu held.
func (m *Manager) levelLocked(id, sub string) level {
	l := gone
	for _, p := range m.who[id] {
		if !p.guest || p.sub != sub {
			continue
		}
		if p.mode == string(provider.AttachControl) {
			return typing
		}
		l = viewing
	}
	return l
}

// shownName is how a line names a guest. A display name is the guest's
// own words: it is quoted, with no quote of its own, so that a name such
// as `Bob left, Carol joined (can type)` cannot pass for the line's own
// text (review of #190, low (c)). The provider keeps every letter and
// digit and may drop the rest (tmux's notifyText), so a name with neither
// would show as "": it is Someone, as is no name.
func shownName(display string) string {
	d := strings.ReplaceAll(display, `"`, "")
	if !strings.ContainsFunc(d, isLetterOrDigit) {
		return "Someone"
	}
	if r := []rune(d); len(r) > maxAnnounceName {
		d = string(r[:maxAnnounceName]) + "…"
	}
	return `"` + d + `"`
}

// announceLocked records, with attMu held and m.who already changed, that
// guest who's attachments to terminal id changed: attached, or released.
// Under attMu, so that a line (takeNoteLine, which reads m.who under the
// same lock) sees every change it is told of, and is told of every change
// it sees. Best effort: a failed line changes no access.
func (m *Manager) announceLocked(id string, who presence, attached bool) {
	n, ok := m.terminals.(provider.TerminalNotifier)
	if !ok || !who.guest {
		return
	}
	m.noteMu.Lock()
	defer m.noteMu.Unlock()
	q := m.queueLocked(id)
	c := q.changed[who.sub]
	if c == nil {
		c = &change{}
		q.changed[who.sub] = c
		q.order = append(q.order, who.sub)
	}
	c.name = shownName(who.display)
	if attached && who.mode == string(provider.AttachControl) {
		c.sawType = true
	}
	m.armLocked(id, n, q)
}

// copyPausedText is the line a terminal shows as its first typist joins
// (pauseCopies), after the join.
const copyPausedText = "program copy is paused while someone else can type here"

// notice queues text, a notice of terminal id's next line, once.
func (m *Manager) notice(id string, n provider.TerminalNotifier, text string) {
	m.noteMu.Lock()
	defer m.noteMu.Unlock()
	q := m.queueLocked(id)
	if !slices.Contains(q.notices, text) {
		q.notices = append(q.notices, text)
	}
	m.armLocked(id, n, q)
}

// queueLocked is terminal id's queue; noteMu held.
func (m *Manager) queueLocked(id string) *noteQueue {
	q := m.notes[id]
	if q == nil {
		q = &noteQueue{shown: map[string]level{}, changed: map[string]*change{}}
		m.notes[id] = q
	}
	return q
}

// armLocked schedules q's line; noteMu held. Coalesced (review finding 2,
// #190): at most one line per terminal every announceGap, carrying what
// changed since, so a guest who opens and closes streams in a loop cannot
// flood the owner's screen.
func (m *Manager) armLocked(id string, n provider.TerminalNotifier, q *noteQueue) {
	if q.armed || m.hooks.holdNotes {
		return
	}
	q.armed = true
	wait := announceGap - time.Since(q.last)
	time.AfterFunc(max(wait, 0), func() { m.flushNotes(id, n) })
}

// announceGap is the least time between two join lines in one terminal.
// A line names every can-type join, first, as there are at most as many
// as guest attachments; then at most maxNamedDepartures departures,
// counting the rest, so that, with ordinary names, an 80-column line
// still shows what follows (`Lem: "Dave" joined (can type), "Alice" left,
// "Carol" left, 3 more left` is 70 columns; tmux cuts a line at the
// client's width); and viewers while the line has room for
// maxAnnounceLines entries, counting the rest. maxAnnounceName is the
// characters of a name it shows.
var announceGap = 2 * time.Second

const (
	maxNamedDepartures = 2
	maxAnnounceLines   = 3
	maxAnnounceName    = 40
)

// noteQueue is one terminal's join lines: what the owner was last told,
// and what changed since.
type noteQueue struct {
	shown   map[string]level   // each guest the last lines showed present, by subject
	changed map[string]*change // guests whose attachments changed since, by subject
	order   []string           // changed's subjects, in the order of their first change
	notices []string           // notices not yet shown, in order
	armed   bool               // a line is scheduled
	last    time.Time          // the last line
}

// change is one guest's since the last line: the name to show (from
// their latest attachment's share), and whether they attached a can-type
// attachment.
type change struct {
	name    string
	sawType bool
}

// noteKind orders a line's entries.
type noteKind int

const (
	noteTyping noteKind = iota // a can-type join
	noteLeft                   // a departure
	noteNotice                 // a notice
	noteOther                  // a viewer's join, a typist now viewing
)

// noteItem is one entry of a line.
type noteItem struct {
	kind noteKind
	text string
}

// personItems is what a line says of one guest who was shown at prev and
// is at cur now; sawType: they attached a can-type attachment since.
func personItems(name string, prev, cur level, sawType bool) []noteItem {
	if cur == gone {
		if sawType && prev != typing {
			return []noteItem{{noteLeft, name + " left (could type)"}}
		}
		return []noteItem{{noteLeft, name + " left"}}
	}
	var out []noteItem
	gained := prev != typing && (cur == typing || sawType)
	if gained {
		out = append(out, noteItem{noteTyping, name + " joined (can type)"})
	}
	switch {
	case cur == typing:
	case prev == typing || gained:
		out = append(out, noteItem{noteOther, name + " now viewing"})
	case prev == gone:
		out = append(out, noteItem{noteOther, name + " joined (viewing)"})
	}
	return out
}

// noteLine is the line for items. tmux cuts a line at the client's width,
// so the order is what an owner must not miss. Every can-type join first:
// a hidden one is the dangerous direction, and two departures with
// 40-character names alone take more than 80 columns (verification of
// #198). Then departures, at most maxNamedDepartures named (an owner
// must never miss that someone left: #193's harness saw "…, 4 more" hide
// it); the notices (the copy pause, about a can-type join); viewers while
// the line has room; and last the counts, of departures and viewers not
// named. No entry is ever dropped: each is named or counted.
func noteLine(items []noteItem) string {
	var by [noteOther + 1][]string
	for _, it := range items {
		by[it.kind] = append(by[it.kind], it.text)
	}
	left, other := by[noteLeft], by[noteOther]
	nl := min(len(left), maxNamedDepartures)
	parts := append([]string{}, by[noteTyping]...)
	parts = append(parts, left[:nl]...)
	parts = append(parts, by[noteNotice]...)
	no := min(len(other), max(maxAnnounceLines-len(parts), 0))
	parts = append(parts, other[:no]...)
	if more := len(left) - nl; more > 0 {
		parts = append(parts, strconv.Itoa(more)+" more left")
	}
	if more := len(other) - no; more > 0 {
		parts = append(parts, strconv.Itoa(more)+" more viewing")
	}
	return strings.Join(parts, ", ")
}

// takeNoteLine is terminal id's next line, from what changed since the
// last; what it says is recorded as shown.
func (m *Manager) takeNoteLine(id string) string {
	m.attMu.Lock()
	defer m.attMu.Unlock()
	m.noteMu.Lock()
	defer m.noteMu.Unlock()
	q := m.notes[id]
	if q == nil {
		return ""
	}
	var items []noteItem
	for _, sub := range q.order {
		c := q.changed[sub]
		cur := m.levelLocked(id, sub)
		items = append(items, personItems(c.name, q.shown[sub], cur, c.sawType)...)
		if cur == gone {
			delete(q.shown, sub)
		} else {
			q.shown[sub] = cur
		}
	}
	for _, t := range q.notices {
		items = append(items, noteItem{noteNotice, t})
	}
	clear(q.changed)
	q.order, q.notices, q.armed, q.last = nil, nil, false, time.Now()
	return noteLine(items)
}

// flushNotes shows a terminal's next line.
func (m *Manager) flushNotes(id string, n provider.TerminalNotifier) {
	text := m.takeNoteLine(id)
	if text == "" || m.isClosed() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), announceTimeout)
	defer cancel()
	err := n.Notify(ctx, id, strings.ToValidUTF8(text, ""))
	switch {
	case err == nil:
	case errors.Is(err, tmux.ErrNoNotify):
		// The same on every join on this tmux: said once a process.
		noNotifyOnce.Do(func() { log.Printf("resources: no join lines: %v", err) })
	default:
		log.Printf("resources: %s: join line: %v", id, err)
	}
}

// noNotifyOnce: a tmux with no display-message -c is logged once.
var noNotifyOnce sync.Once

// isLetterOrDigit: what every provider shows of a display name.
func isLetterOrDigit(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }
