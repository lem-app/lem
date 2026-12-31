// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/turn"
)

// holder is whose connection a conn is, and all the hub can ask about them. h.mu is held for what
// reads or changes the socket, or c is no longer in h.conns.
type holder interface {
	// Once opened, a connection ends with its lease and no longer by its age.
	opened() bool
	openedBy(b *browserSession) bool
	open(b *browserSession)
	// An orphan has nobody to send to and is not extended, yet every revocation still finds it.
	orphan()
	orphaned() bool
	// Whether its lease is to be extended.
	live() bool
	// Everything relayed or sent about the connection goes there alone; nil for nobody.
	to() func(msg any) bool

	is(who identity) bool
	ofSession(sid string) bool
	ofTab(match func(tabID, jkt string) bool) bool
	// Whether that machine asked for it, of another.
	askedBy(machineID string) bool
	// Whether what the machine it goes to says of who may reach it leaves it standing.
	grantedBy(l *accessList, at time.Time) bool
	// The open socket that has the connection where b does not.
	rival(b *browserSession) *browserSession

	allowed(ctx context.Context, h *Hub, c *conn, a *engineSession) bool
	// Whether nothing but a re-key of its tab ended its access.
	rekeyed(ctx context.Context, h *Hub, c *conn, a *engineSession) bool

	// The user whose allowances it counts in.
	account() string
	pool(c *conn) turn.Pool
	// The machine whose count of relay credentials it is in.
	relays(c *conn) string
	actor(e audit.Event) audit.Event
}

type identity struct {
	userID, sid string
	// Only that tab session's sockets under that key open it; a re-key or the tab session's end ends it.
	tabID, jkt string
}

type person struct {
	identity
	browser *browserSession
	// An established connection outlives its socket, for a restart to take back.
	lost bool
}

func (p *person) opened() bool { return p.browser != nil }

func (p *person) openedBy(b *browserSession) bool { return p.browser == b }

func (p *person) open(b *browserSession) { p.browser, p.lost = b, false }

func (p *person) orphan() { p.lost = true }

func (p *person) orphaned() bool { return p.lost }

func (p *person) live() bool {
	return p.browser != nil && !p.lost && !p.browser.p.closed() && p.browser.probe == nil
}

func (p *person) to() func(msg any) bool {
	if p.browser == nil || p.lost {
		return nil
	}
	return p.browser.p.send
}

func (p *person) is(who identity) bool { return p.identity == who }

func (p *person) ofSession(sid string) bool { return p.sid == sid }

func (p *person) ofTab(match func(tabID, jkt string) bool) bool {
	return p.tabID != "" && match(p.tabID, p.jkt)
}

func (p *person) askedBy(string) bool { return false }

func (p *person) grantedBy(*accessList, time.Time) bool { return true }

func (p *person) rival(b *browserSession) *browserSession {
	if p.browser == nil || p.lost || p.browser == b || p.browser.p.closed() {
		return nil
	}
	return p.browser
}

func (p *person) allowed(ctx context.Context, h *Hub, c *conn, a *engineSession) bool {
	return p.allowedUnder(ctx, h, c, p.jkt, a)
}

func (p *person) rekeyed(ctx context.Context, h *Hub, c *conn, a *engineSession) bool {
	if p.tabID == "" {
		return false
	}
	st, err := h.db.TabByID(ctx, p.tabID)
	return err == nil && st.JKT != p.jkt && p.allowedUnder(ctx, h, c, st.JKT, a)
}

func (p *person) allowedUnder(ctx context.Context, h *Hub, c *conn, jkt string, a *engineSession) bool {
	now := h.now()
	sess, err := h.db.LiveSessionBySID(ctx, p.sid, now)
	if err != nil || sess.UserID != p.userID {
		return false
	}
	u, err := h.db.UserByID(ctx, p.userID)
	if err != nil || !u.Active() {
		return false
	}
	m, err := h.db.MachineByID(ctx, c.machineID)
	if err != nil || m.Status != "active" {
		return false
	}
	owner := p.userID
	if c.shareID != "" {
		if !h.guestStillAllowed(ctx, c, sess, now, a) {
			return false
		}
		owner = c.ownerID
	}
	if !h.tabStillAllowed(ctx, p.tabID, jkt) {
		return false
	}
	role, err := h.db.Role(ctx, m.TenantID, owner)
	return err == nil && role == "owner"
}

func (p *person) account() string { return p.userID }

func (p *person) pool(c *conn) turn.Pool {
	if c.shareID != "" {
		return turn.Shared
	}
	return turn.Own
}

func (p *person) relays(c *conn) string { return c.machineID }

func (p *person) actor(e audit.Event) audit.Event {
	e.ActorID, e.SessionSID = p.userID, p.sid
	return e
}
