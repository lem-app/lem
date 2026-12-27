// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"log/slog"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (a *engineSession) restartable() bool { return a.proto >= wire.VersionRestart }

func (a *engineSession) updatable() bool { return a.proto >= wire.VersionUpdate }

// A holder that answers the probe is a live page and keeps its connection: a
// duplicated tab copies its tab key, and this stops it taking its twin's.
func (h *Hub) restart(ctx context.Context, b *browserSession, cid string) {
	// One uniform refusal for the browser; the log keeps the reason.
	refuse := func(reason string) {
		logRestart(cid, "refused", reason)
		b.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: cid, Code: "rejected"})
	}
	var c *conn
	for probed := false; ; probed = true {
		var holder *browserSession
		var pr *holderProbe
		var start bool
		c, holder, pr, start = h.restartGate(b, cid, probed)
		if c == nil {
			refuse("gate")
			return
		}
		if holder == nil {
			break
		}
		silent := h.probeHolder(holder, pr, start)
		if f := h.restartProbed.Load(); f != nil {
			(*f)(start)
		}
		if !silent {
			refuse("holder_live")
			return
		}
	}
	now := time.Now()
	a := h.engine(c.machineID)
	if a == nil || !a.restartable() {
		h.restartRefused(c)
		refuse("engine_version")
		return
	}
	if !h.stillAllowed(ctx, c, a) {
		if h.forgetIf(c) {
			h.revokePermits(c.machineID, []string{c.jti})
		}
		refuse("not_allowed")
		return
	}
	// A restart passes none of a new connection's limits, hence its own budgets.
	if !h.allowRestart(c, now) {
		h.restartRefused(c)
		refuse("budget")
		return
	}
	ice, reason := h.restartICE(ctx, c)
	if reason != "" {
		h.restartRefused(c)
		refuse(reason)
		return
	}
	if f := h.restartChecked.Load(); f != nil {
		(*f)()
	}
	// Under the lock browserGone orphans under, so an asker that closed during the
	// checks takes nothing back. enqueue, not send: closing a slow peer writes to
	// its socket, never under h.mu.
	h.mu.Lock()
	if h.conns[cid] != c || b.p.closed() {
		c.restarting = false
		h.mu.Unlock()
		refuse("ended")
		return
	}
	c.browser, c.orphan, c.ice = b, false, ice
	c.round++
	c.offers, c.answers, c.engineICE, c.browserICE = 0, 0, 0, 0
	c.extended = time.Now()
	transport := c.transport
	_, bSlow := b.p.enqueue(&wire.ConnectionRestarting{Envelope: env(), CID: cid, ICEServers: ice})
	_, aSlow := a.p.enqueue(&wire.LeaseExtend{Envelope: env(), CID: cid})
	if !aSlow {
		a.rounds.begin(cid, time.Now())
		_, aSlow = a.p.enqueue(&wire.ConnectionRestart{Envelope: env(), CID: cid, ICEServers: hostICE(ice, transport)})
	}
	h.mu.Unlock()
	logRestart(cid, "accepted", "")
	if bSlow {
		b.p.close(wire.CloseReauth, "too slow")
	}
	if aSlow {
		a.p.close(wire.CloseReauth, "too slow")
	}
}

// No other restart of c runs: it is marked as restarting.
func (h *Hub) allowRestart(c *conn, now time.Time) bool {
	if h.restartsConn.Exceeded(c.cid, now) || !h.restartsMachine.Allow(c.machineID+"/"+string(c.pool()), now) {
		return false
	}
	h.restartsConn.Add(c.cid, now)
	return true
}

// A refusal is Debug: a socket can ask as fast as its message limit allows. The mint limit's is
// Info: a person waits minutes on it, and the connection's restart budget bounds how often it comes.
func logRestart(cid, outcome, reason string) {
	switch reason {
	case "":
		slog.Info("cp: restart", "cid", cid, "outcome", outcome)
		return
	case "mint_limited":
		slog.Info("cp: restart", "cid", cid, "outcome", outcome, "reason", reason)
		return
	}
	slog.Debug("cp: restart", "cid", cid, "outcome", outcome, "reason", reason)
}

type holderProbe struct {
	done     chan struct{}
	answered bool
}

// Identity checks come first, so no other principal can make the control
// plane ping anyone's socket.
func (h *Hub) restartGate(b *browserSession, cid string, probed bool) (*conn, *browserSession, *holderProbe, bool) {
	tabID, jkt := b.tabOf()
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	ok := c != nil && c.browser != nil && c.established &&
		c.sid == b.p0.Session.SID && c.userID == b.p0.User.ID && c.tabID == tabID && c.jkt == jkt &&
		now.Sub(c.extended) < h.t.Lease &&
		!(c.restarting && now.Sub(c.restartAt) < RestartInFlight) &&
		now.Sub(c.restartAt) >= RestartEvery
	if !ok {
		return nil, nil, nil, false
	}
	if holder := c.holder(); holder != nil && holder != b && !holder.p.closed() {
		if probed || now.Sub(holder.answered) < RestartProbeCooldown {
			return nil, nil, nil, false
		}
		if holder.probe != nil {
			return c, holder, holder.probe, false
		}
		holder.probe = &holderProbe{done: make(chan struct{})}
		return c, holder, holder.probe, true
	}
	// A guest's connection taken back holds a place again, so it must pass open's limits.
	if c.browser != b && h.guestOpenRefused(c) {
		return nil, nil, nil, false
	}
	c.restarting, c.restartAt = true, now
	c.replaceUntil = now.Add(RestartInFlight + RestartEvery)
	return c, nil, nil, false
}

// The silent holder's close runs apart, so a write stuck on its dead path
// never adds to the wait.
func (h *Hub) probeHolder(holder *browserSession, pr *holderProbe, start bool) bool {
	if !start {
		<-pr.done
		return !pr.answered
	}
	answered := holder.p.ping(h.restartProbe())
	h.mu.Lock()
	pr.answered = answered
	holder.probe = nil
	if answered {
		holder.answered = time.Now()
	} else {
		for _, c := range h.conns {
			if c.browser == holder && c.established {
				c.orphan = true
			}
		}
	}
	h.mu.Unlock()
	close(pr.done)
	if !answered {
		go holder.p.close(wire.SignalingReconnect, "no answer")
	}
	return !answered
}

func (h *Hub) restartProbe() time.Duration {
	if h.t.RestartProbe > 0 {
		return h.t.RestartProbe
	}
	return RestartProbe
}

// The replaces window stays open: the asker falls back to a full reconnect
// naming this connection, which must end it.
func (h *Hub) restartRefused(c *conn) {
	h.mu.Lock()
	c.restarting = false
	h.mu.Unlock()
}

// The read loop keeps reading pongs while a probe waits: two sockets asking
// for each other's connections each still answer the other's ping.
func (h *Hub) queueRestart(ctx context.Context, b *browserSession, cid string) {
	b.restartOnce.Do(func() {
		b.restarts = make(chan string, restartQueue)
		go func() {
			for {
				select {
				case <-b.p.done:
					return
				case cid := <-b.restarts:
					h.restart(ctx, b, cid)
				}
			}
		}()
	})
	select {
	case b.restarts <- cid:
	default:
		b.p.send(&wire.BrowserConnectionError{Envelope: env(), CID: cid, Code: "rejected"})
	}
}

const restartQueue = 32

func (h *Hub) forgetIf(c *conn) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.conns[c.cid] != c {
		return false
	}
	delete(h.conns, c.cid)
	return true
}

func (h *Hub) restartICE(ctx context.Context, c *conn) ([]wire.ICEServer, string) {
	if c.lists() && c.transport != string(protocol.TransportRelay) {
		return h.turn.STUN(), ""
	}
	pool := c.pool()
	state, problem, err := h.relayDecision(ctx, c.userID, pool, c.transport)
	if err != nil || problem != "" {
		return nil, "relay"
	}
	ice, _, problem, err := h.mintICE(ctx, c.userID, pool, c.machineID, c.transport, state)
	if problem == "rate_limited" {
		return nil, "mint_limited"
	}
	if err != nil || problem != "" {
		return nil, "relay"
	}
	return ice, ""
}

func (h *Hub) disconnected(a *engineSession, cid string) {
	now := time.Now()
	h.mu.Lock()
	c := h.conns[cid]
	ok := c != nil && c.machineID == a.machineID && c.holder() != nil && c.established &&
		!(c.restarting && now.Sub(c.restartAt) < RestartInFlight) && now.Sub(c.disconnected) >= DisconnectedEvery
	var b *browserSession
	if ok {
		c.disconnected, b = now, c.browser
	}
	h.mu.Unlock()
	if ok {
		slog.Info("cp: connection disconnected", "cid", cid)
		b.p.send(&wire.ConnectionDisconnected{Envelope: env(), CID: cid})
	}
}
