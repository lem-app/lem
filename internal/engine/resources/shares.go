// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"encoding/json"
	"log"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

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

// RefuseShares has gone asked of each share a share.grant names, in the write to the list, so that no
// revocation comes between the two.
func (m *Manager) RefuseShares(gone func(id string, listed bool) bool) {
	m.shMu.Lock()
	m.shareGone = gone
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
	m.shMu.Lock()
	gone := m.shareGone
	m.shMu.Unlock()
	err := m.update(func(st *state.State) error {
		if st.Tombstoned(a.GrantID) || gone != nil && gone(a.GrantID, st.FindShare(a.GrantID) >= 0) {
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

// What the frame is given as a name: no control characters, no more than the notice allows,
// and Someone for one that would show as nothing. The frame draws it in a box of its own, so
// a name like `Bob left, Carol joined (can type)` cannot pass for the line's own words.
func shownName(display string) string {
	d := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == utf8.RuneError {
			return -1
		}
		return r
	}, strings.ToValidUTF8(display, ""))
	if !strings.ContainsFunc(d, isLetterOrDigit) {
		return "Someone"
	}
	if r := []rune(d); len(r) > maxAnnounceName {
		d = string(r[:maxAnnounceName])
	}
	return d
}

// Under attMu, so a line reading m.who sees every change it is told of. Best effort: a failed
// line changes no access.
func (m *Manager) announceLocked(id string, who presence, attached bool) {
	if !who.guest {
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
	m.armLocked(id, q)
}

// notice queues a notice that says one fixed thing, beside the join lines.
func (m *Manager) notice(id string, kind byte) {
	m.noteMu.Lock()
	defer m.noteMu.Unlock()
	q := m.queueLocked(id)
	if !slices.Contains(q.notices, kind) {
		q.notices = append(q.notices, kind)
	}
	m.armLocked(id, q)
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
func (m *Manager) armLocked(id string, q *noteQueue) {
	if q.armed || m.hooks.holdNotes {
		return
	}
	q.armed = true
	wait := announceGap - time.Since(q.last)
	time.AfterFunc(max(wait, 0), func() { m.flushNotes(id) })
}

var announceGap = 2 * time.Second

// A notice names so many; who is beyond them is counted.
const (
	maxNamedDepartures = 2
	maxAnnounceLines   = 3
	maxAnnounceName    = 40
)

type noteQueue struct {
	shown   map[string]level
	changed map[string]*change
	order   []string
	notices []byte
	armed   bool
	last    time.Time
}

type change struct {
	name    string
	sawType bool
}

func personItems(name string, prev, cur level, sawType bool) []wire.NoticeItem {
	if cur == gone {
		if sawType && prev != typing {
			return []wire.NoticeItem{{Kind: wire.NoticeLeftTyped, Name: name}}
		}
		return []wire.NoticeItem{{Kind: wire.NoticeLeft, Name: name}}
	}
	var out []wire.NoticeItem
	gained := prev != typing && (cur == typing || sawType)
	if gained {
		out = append(out, wire.NoticeItem{Kind: wire.NoticeJoinedTyping, Name: name})
	}
	switch {
	case cur == typing:
	case prev == typing || gained:
		out = append(out, wire.NoticeItem{Kind: wire.NoticeNowViewing, Name: name})
	case prev == gone:
		out = append(out, wire.NoticeItem{Kind: wire.NoticeJoinedViewing, Name: name})
	}
	return out
}

// noteLine orders what one notice says: who can now type first, then who left, then what
// the engine itself has to say, then the rest. No entry is dropped: each is named or
// counted. A notice holds wire.MaxNoticeItems; what is past that goes in the next.
func noteLine(items []wire.NoticeItem) [][]wire.NoticeItem {
	var typed, left, fixed, other []wire.NoticeItem
	for _, it := range items {
		switch it.Kind {
		case wire.NoticeJoinedTyping:
			typed = append(typed, it)
		case wire.NoticeLeft, wire.NoticeLeftTyped:
			left = append(left, it)
		case wire.NoticeJoinedViewing, wire.NoticeNowViewing:
			other = append(other, it)
		default:
			fixed = append(fixed, it)
		}
	}
	nl := min(len(left), maxNamedDepartures)
	parts := append([]wire.NoticeItem{}, typed...)
	parts = append(parts, left[:nl]...)
	parts = append(parts, fixed...)
	no := min(len(other), max(maxAnnounceLines-len(parts), 0))
	parts = append(parts, other[:no]...)
	if more := len(left) - nl; more > 0 {
		parts = append(parts, wire.NoticeItem{Kind: wire.NoticeMoreLeft, Count: uint16(min(more, 65535))})
	}
	if more := len(other) - no; more > 0 {
		parts = append(parts, wire.NoticeItem{Kind: wire.NoticeMoreViewing, Count: uint16(min(more, 65535))})
	}
	var out [][]wire.NoticeItem
	for len(parts) > 0 {
		n := min(len(parts), wire.MaxNoticeItems)
		out = append(out, parts[:n])
		parts = parts[n:]
	}
	return out
}

// personNote is one person at a terminal: as a frame was last told of them, and as they are.
type personNote struct {
	sub, name string
	prev, cur level
	sawType   bool
}

func (p personNote) items() []wire.NoticeItem { return personItems(p.name, p.prev, p.cur, p.sawType) }

// tellLocked takes in what has become of people since, while what was there to tell of them
// waits: each is told as they are when the notice is made, never as they were in between. One
// who left and is back before anyone was told is told as newly come, so that the last word on
// them is that they are here and what they may do.
func (s *TermStream) tellLocked(people []personNote) {
	for _, n := range people {
		i := slices.IndexFunc(s.people, func(p personNote) bool { return p.sub == n.sub })
		if i < 0 {
			s.people = append(s.people, n)
			continue
		}
		p := &s.people[i]
		if p.cur == gone && n.cur != gone {
			p.prev, p.sawType = gone, false
		}
		p.name, p.cur, p.sawType = n.name, n.cur, p.sawType || n.sawType || n.cur == typing
	}
}

// noticeLocked is the next notice of what waits to be told, and leaves what is past it.
func (s *TermStream) noticeLocked() []wire.NoticeItem {
	var items []wire.NoticeItem
	for _, p := range s.people {
		items = append(items, p.items()...)
	}
	for _, k := range s.fixed {
		items = append(items, wire.NoticeItem{Kind: k})
	}
	lines := noteLine(items)
	if len(lines) == 0 {
		s.people, s.fixed = nil, nil
		return nil
	}
	if len(lines) == 1 {
		s.people, s.fixed = nil, nil
		return lines[0]
	}
	// More than one notice holds, which only people who can type make it: they are told
	// first, and that copies are paused for them.
	var out []wire.NoticeItem
	for i := range s.people {
		p := &s.people[i]
		if it := p.items(); len(it) > 0 && it[0].Kind == wire.NoticeJoinedTyping && len(out) < wire.MaxNoticeItems-1 {
			out = append(out, it[0])
			p.prev, p.sawType = typing, false
		}
	}
	if i := slices.Index(s.fixed, wire.NoticeCopyPaused); i >= 0 {
		out = append(out, wire.NoticeItem{Kind: wire.NoticeCopyPaused})
		s.fixed = slices.Delete(s.fixed, i, i+1)
	}
	return out
}

func (m *Manager) takeNotes(id string) (people []personNote, fixed []byte) {
	m.attMu.Lock()
	defer m.attMu.Unlock()
	m.noteMu.Lock()
	defer m.noteMu.Unlock()
	q := m.notes[id]
	if q == nil {
		return nil, nil
	}
	for _, sub := range q.order {
		c := q.changed[sub]
		cur := m.levelLocked(id, sub)
		people = append(people, personNote{sub: sub, name: c.name, prev: q.shown[sub], cur: cur, sawType: c.sawType})
		if cur == gone {
			delete(q.shown, sub)
		} else {
			q.shown[sub] = cur
		}
	}
	fixed = q.notices
	clear(q.changed)
	q.order, q.notices, q.armed, q.last = nil, nil, false, time.Now()
	return people, fixed
}

// flushNotes tells the owner's attachments who came and went. A guest's are told nothing of
// the others there.
func (m *Manager) flushNotes(id string) {
	people, fixed := m.takeNotes(id)
	if len(people)+len(fixed) == 0 || m.isClosed() {
		return
	}
	for _, s := range m.streamsOf(id) {
		if !s.guest {
			s.tell(people, fixed...)
		}
	}
}

func isLetterOrDigit(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }
