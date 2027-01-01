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
		var rival *browserSession
		var pr *holderProbe
		var start bool
		c, rival, pr, start = h.restartGate(b, cid, probed)
		if c == nil {
			refuse("gate")
			return
		}
		if rival == nil {
			break
		}
		silent := h.probeHolder(rival, pr, start)
		if f := h.restartProbed.Load(); f != nil {
			(*f)(start)
		}
		if !silent {
			refuse("holder_live")
			return
		}
	}
	h.restartOn(ctx, c, b.p, func() { c.holder.open(b) }, func(ice []wire.ICEServer) any {
		return &wire.ConnectionRestarting{Envelope: env(), CID: cid, ICEServers: ice}
	}, refuse)
}

// c is marked as restarting. taken runs under h.mu, once nothing refuses it any more.
func (h *Hub) restartOn(ctx context.Context, c *conn, asker *peer, taken func(), answer func(ice []wire.ICEServer) any,
	refuse func(reason string)) {
	now, cid := time.Now(), c.cid
	a := h.engine(c.machineID)
	if a == nil || !a.restartable() {
		h.restartRefused(c)
		refuse("engine_version")
		return
	}
	if !c.holder.allowed(ctx, h, c, a) {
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
	if h.conns[cid] != c || asker.closed() {
		c.restarting, c.admitting = false, false
		h.mu.Unlock()
		refuse("ended")
		return
	}
	taken()
	c.ice, c.admitting = ice, false
	c.round++
	c.offers, c.answers, c.engineICE, c.browserICE = 0, 0, 0, 0
	c.extended = time.Now()
	transport := c.transport
	_, askerSlow := asker.enqueue(answer(ice))
	_, aSlow := a.p.enqueue(&wire.LeaseExtend{Envelope: env(), CID: cid})
	if !aSlow {
		a.rounds.begin(cid, time.Now())
		_, aSlow = a.p.enqueue(&wire.ConnectionRestart{Envelope: env(), CID: cid, ICEServers: hostICE(ice, transport)})
	}
	h.mu.Unlock()
	logRestart(cid, "accepted", "")
	if askerSlow {
		asker.close(wire.CloseReauth, "too slow")
	}
	if aSlow {
		a.p.close(wire.CloseReauth, "too slow")
	}
}

// No other restart of c is being checked: it is marked as admitting.
func (h *Hub) allowRestart(c *conn, now time.Time) bool {
	if h.restartsConn.Exceeded(c.cid, now) || !h.restartsMachine.Allow(c.machineID+"/"+string(c.holder.pool(c)), now) {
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
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	if c == nil || !c.holder.is(b.identity()) || !h.mayRestart(c, now) {
		return nil, nil, nil, false
	}
	if rival := c.holder.rival(b); rival != nil {
		if probed || now.Sub(rival.answered) < RestartProbeCooldown {
			return nil, nil, nil, false
		}
		if rival.probe != nil {
			return c, rival, rival.probe, false
		}
		rival.probe = &holderProbe{done: make(chan struct{})}
		return c, rival, rival.probe, true
	}
	// A guest's connection taken back holds a place again, so it must pass open's limits.
	if !c.holder.openedBy(b) && h.guestOpenRefused(c) {
		return nil, nil, nil, false
	}
	c.beginRestart(now)
	c.replaceUntil = now.Add(RestartInFlight + RestartEvery)
	return c, nil, nil, false
}

// h.mu is held. A restart in flight gives way to another only on the host's word that the path it
// found is lost again: a browser alone cannot have one restart after the other.
func (h *Hub) mayRestart(c *conn, now time.Time) bool {
	return c.holder.opened() && c.established && now.Sub(c.extended) < h.t.Lease &&
		(!c.inFlight(now) || c.lostAgain) && now.Sub(c.restartAt) >= RestartEvery
}

func (c *conn) beginRestart(now time.Time) {
	c.restarting, c.restartAt, c.admitting, c.lostAgain = true, now, true, false
}

func (c *conn) inFlight(now time.Time) bool {
	return c.restarting && now.Sub(c.restartAt) < RestartInFlight
}

// Both ends then have the restart's descriptions, and only the round trip is owed.
func (c *conn) restartAnswered() bool { return c.restarting && !c.admitting && c.answers > 0 }

// The silent holder's close runs apart, so a write stuck on its dead path
// never adds to the wait.
func (h *Hub) probeHolder(rival *browserSession, pr *holderProbe, start bool) bool {
	if !start {
		<-pr.done
		return !pr.answered
	}
	answered := rival.p.ping(h.restartProbe())
	h.mu.Lock()
	pr.answered = answered
	rival.probe = nil
	if answered {
		rival.answered = time.Now()
	} else {
		for _, c := range h.conns {
			if c.holder.openedBy(rival) && c.established {
				c.holder.orphan()
			}
		}
	}
	h.mu.Unlock()
	close(pr.done)
	if !answered {
		go rival.p.close(wire.SignalingReconnect, "no answer")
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
	c.restarting, c.admitting = false, false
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
	pool := c.holder.pool(c)
	state, problem, err := h.relayDecision(ctx, c.holder.account(), pool, c.transport)
	if err != nil || problem != "" {
		return nil, "relay"
	}
	ice, _, problem, err := h.mintICE(ctx, c.holder.account(), pool, c.holder.relays(c), c.transport, state)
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
	ok := c != nil && c.machineID == a.machineID && c.holder.to() != nil && c.established &&
		(!c.inFlight(now) || c.restartAnswered()) && now.Sub(c.disconnected) >= DisconnectedEvery
	var tell func(msg any) bool
	if ok {
		c.disconnected, c.lostAgain, tell = now, c.inFlight(now), c.holder.to()
	}
	h.mu.Unlock()
	if ok {
		slog.Info("cp: connection disconnected", "cid", cid)
		tell(&wire.ConnectionDisconnected{Envelope: env(), CID: cid})
	}
}
