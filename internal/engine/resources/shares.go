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

// The engine is the authority for shares: a non-owner is admitted only through a share found here.

// Fixed safety rules, enforced by the engine as well as the CP.
var maxShareLife = map[protocol.Role]time.Duration{
	protocol.RoleTerminalViewer: protocol.MaxShareLifetime,
	protocol.RoleTerminalTypist: 30 * 24 * time.Hour,
	protocol.RoleAppUser:        protocol.MaxShareLifetime,
}

func (m *Manager) Share(id string) (protocol.Share, bool) { return m.cfg.Store.Share(id) }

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

// Operations are never admitted this way: their grants carry no Via.
func (m *Manager) guestAdmitted(g protocol.Grant, act protocol.Action, target resource.Ref) bool {
	o := m.cfg.Owner
	if g.Via == "" || g.Principal.Issuer != o.Issuer || g.Principal.Tenant != o.Tenant || g.Principal.Subject == o.Subject {
		return false
	}
	switch act {
	case protocol.ActTerminalAttach, protocol.ActTerminalView:
	case protocol.ActAppOpen:
		// Below version 4 an app's guest is refused here too, not only by the verifier.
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
	// No pin, no share: an app not running, or whose program cannot be told, is refused unavailable
	// and not recorded, so a resend once it runs is answered afresh.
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
			// Continue sharing must never add or renew a share.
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
				// never an app share without a pin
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
		m.setHeld(a.GrantID, op.Target.ID, false)
	}
	m.journalOp(done, rawArgs)
	log.Printf("resources: %s %s %s: %s (renewed %v, repinned %v)", done.Kind, done.ID, done.Target.ID, done.State, renewed, repinned)
	return outcomeOf(done)
}

type presence struct {
	sub, mode string
	guest     bool
	role      protocol.Role
	display   string
}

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
	for _, a := range m.appAttachedLocked() {
		if len(out) == 1024 {
			return out
		}
		out = append(out, a)
	}
	return out
}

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

const announceTimeout = 2 * time.Second

// Lines are about people, not attachments, compared with what the owner was last told, so the
// owner never believes someone who can type cannot, nor that someone present has left.

type level int

const (
	gone level = iota
	viewing
	typing
)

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

// Quoted, so a name like `Bob left, Carol joined (can type)` cannot pass for the line's own text;
// one that would show empty is Someone.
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

// Under attMu, so a line reading m.who sees every change it is told of. Best effort: a failed
// line changes no access.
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

const copyPausedText = "program copy is paused while someone else can type here"

func (m *Manager) notice(id string, n provider.TerminalNotifier, text string) {
	m.noteMu.Lock()
	defer m.noteMu.Unlock()
	q := m.queueLocked(id)
	if !slices.Contains(q.notices, text) {
		q.notices = append(q.notices, text)
	}
	m.armLocked(id, n, q)
}

func (m *Manager) queueLocked(id string) *noteQueue {
	q := m.notes[id]
	if q == nil {
		q = &noteQueue{shown: map[string]level{}, changed: map[string]*change{}}
		m.notes[id] = q
	}
	return q
}

// Coalesced, so a guest opening and closing streams in a loop cannot flood the owner's screen.
func (m *Manager) armLocked(id string, n provider.TerminalNotifier, q *noteQueue) {
	if q.armed || m.hooks.holdNotes {
		return
	}
	q.armed = true
	wait := announceGap - time.Since(q.last)
	time.AfterFunc(max(wait, 0), func() { m.flushNotes(id, n) })
}

// tmux cuts a line at the client's width; these keep an 80-column line showing what follows.
var announceGap = 2 * time.Second

const (
	maxNamedDepartures = 2
	maxAnnounceLines   = 3
	maxAnnounceName    = 40
)

type noteQueue struct {
	shown   map[string]level
	changed map[string]*change
	order   []string
	notices []string
	armed   bool
	last    time.Time
}

type change struct {
	name    string
	sawType bool
}

type noteKind int

const (
	noteTyping noteKind = iota
	noteLeft
	noteNotice
	noteOther
)

type noteItem struct {
	kind noteKind
	text string
}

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

// tmux cuts a line at the client's width, so can-type joins come first, then departures. No entry
// is dropped: each is named or counted.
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
		noNotifyOnce.Do(func() { log.Printf("resources: no join lines: %v", err) })
	default:
		log.Printf("resources: %s: join line: %v", id, err)
	}
}

var noNotifyOnce sync.Once

func isLetterOrDigit(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }
