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

package live

import (
	"context"
	"log/slog"
	"time"

	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// restartable reports whether the session negotiated the ICE restart's
// version (ADR-0017): the only sessions sent connection.restart.
func (a *engineSession) restartable() bool { return a.proto >= wire.VersionRestart }

// restart is signaling connection.restart (ADR-0017 §2, §4): the
// dashboard asks for an ICE restart of an established connection, on the
// socket it has now. The connection is taken back on b only for the same
// user, sign-in session and tab session and key (R4), and only after
// every check of the lease's extension passes again, against the engine
// session the restart goes to (R5); the asker gets fresh ICE servers for
// the connection's own pool and transport, charged as a new connection's
// and within the connection's restart budget (R7, R9), and the host is
// sent connection.restart. Everything else is the uniform
// connection.error, the same for an unknown cid; a connection no longer
// allowed is revoked on its host too.
//
// A socket takes a connection from itself, from a socket that is gone,
// or from one that no longer answers: when the holder still looks open
// (a network change can leave the control plane a half-open socket for
// up to Idle), and only once every identity check passed, the holder is
// pinged (probeHolder). A holder that answers is a live page and keeps
// its connection (a duplicated tab copies its tab key: this is what
// stops it from taking its twin's); one that does not is closed, its
// established connections become orphans, and the restart is decided
// again.
func (h *Hub) restart(ctx context.Context, b *browserSession, cid string) {
	// The browser gets one uniform refusal; the log keeps the reason, as a
	// fixed code (logRestart).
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
			break // taken: restarting is set
		}
		// One probe of a holder at a time: an asker that finds one under
		// way shares its result.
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
	// R5: what the lease's extension checks, now, against a.
	if !h.stillAllowed(ctx, c, a) {
		if h.forgetIf(c) {
			h.revokePermits(c.machineID, []string{c.jti})
		}
		refuse("not_allowed")
		return
	}
	// The connection's own restart budget (R9): its servers are minted
	// below, and a restart passes none of the limits a new connection does.
	if !h.restartsConn.Allow(cid, now) {
		h.restartRefused(c)
		refuse("budget")
		return
	}
	ice, ok := h.restartICE(ctx, c)
	if !ok {
		h.restartRefused(c)
		refuse("relay")
		return
	}
	if f := h.restartChecked.Load(); f != nil {
		(*f)()
	}
	// Taken back, and its messages queued, under the lock browserGone
	// makes an orphan under: an asking socket that closed during the
	// checks above (the database, the servers' minting) has had its
	// browserGone already, which found nothing of its own, so it takes
	// nothing back and extends nothing (R10); one that closes after this
	// finds the connection its own and makes it an orphan again. enqueue,
	// not send: closing a slow peer writes to its socket, never under h.mu.
	h.mu.Lock()
	if h.conns[cid] != c || b.p.closed() {
		// Ended meanwhile (a revocation found it), or the asker is gone:
		// nothing to take back, and c stays as it was (an orphan, if it
		// was one).
		c.restarting = false
		h.mu.Unlock()
		refuse("ended")
		return
	}
	c.browser, c.orphan, c.ice = b, false, ice
	c.offers, c.answers, c.engineICE, c.browserICE = 0, 0, 0, 0
	c.extended = time.Now()
	transport := c.transport
	_, bSlow := b.p.enqueue(&wire.ConnectionRestarting{Envelope: env(), CID: cid, ICEServers: ice})
	_, aSlow := a.p.enqueue(&wire.LeaseExtend{Envelope: env(), CID: cid})
	if !aSlow {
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

// logRestart is the one line a restart leaves in the control plane's log
// at each outcome: the connection's ID and a fixed code, nothing a person
// wrote and no address. accepted and established are Info: R9 bounds them
// (six per connection in 5 minutes). A refusal is Debug: a socket can ask
// for restarts of unknown or too recent cids as fast as its message limit
// lets it (MessagesPerMinute), and each would be a line. The asker's
// refusal stays uniform (R4); the code says to the operator which check
// refused it: gate (R4/R9: unknown, another principal, not established,
// lapsed, in flight or too soon, or a holder that answered a probe
// lately), holder_live (the holder answered this probe), engine_version
// (no engine session, or one below v5), not_allowed (R5), budget (R9),
// relay (R7), ended (a revocation found it meanwhile, or the asker
// closed). "established" is the round trip done (the engine's word).
func logRestart(cid, outcome, reason string) {
	if reason == "" {
		slog.Info("cp: restart", "cid", cid, "outcome", outcome)
		return
	}
	slog.Debug("cp: restart", "cid", cid, "outcome", outcome, "reason", reason)
}

// holderProbe is one probe of a socket that holds a connection a restart
// asks for (restart): done is closed when it is decided; answered then
// says whether the socket answered.
type holderProbe struct {
	done     chan struct{}
	answered bool
}

// restartGate is R4 and R9 under the lock. It returns a nil connection
// when the restart is refused; the connection and a nil holder when it is
// taken (restarting set, the replaces window open); and the connection
// with its holder and the holder's probe when only the holder's silence
// can give it to b: start says the caller is to run that probe. The
// identity checks come first, so that no other principal can make the
// control plane ping anyone's socket. After one probe (probed), a holder
// that still looks live is a live page: refused, and no probe is
// registered that would never run. A holder that answered a probe in the
// last RestartProbeCooldown is not probed again: refused at once.
func (h *Hub) restartGate(b *browserSession, cid string, probed bool) (*conn, *browserSession, *holderProbe, bool) {
	tabID, jkt := b.tabOf()
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	// R4: the same user, session, tab session and key, as open's
	// predicate; established and within its lease, with no restart in
	// flight and none in the last RestartEvery (R9).
	ok := c != nil && c.browser != nil && c.established &&
		c.sid == b.p0.Session.SID && c.userID == b.p0.User.ID && c.tabID == tabID && c.jkt == jkt &&
		now.Sub(c.extended) < h.t.Lease &&
		!(c.restarting && now.Sub(c.restartAt) < RestartInFlight) &&
		now.Sub(c.restartAt) >= RestartEvery
	if !ok {
		return nil, nil, nil, false
	}
	if holder := c.browser; holder != b && !c.orphan && !holder.p.closed() {
		if probed || now.Sub(holder.answered) < RestartProbeCooldown {
			return nil, nil, nil, false
		}
		if holder.probe != nil {
			return c, holder, holder.probe, false
		}
		holder.probe = &holderProbe{done: make(chan struct{})}
		return c, holder, holder.probe, true
	}
	// A guest's connection taken back from a gone socket holds a place
	// again: only within the limits open checks (orphans hold none).
	if c.browser != b && h.guestOpenRefused(c) {
		return nil, nil, nil, false
	}
	c.restarting, c.restartAt = true, now // held while it is decided
	c.replaceUntil = now.Add(RestartInFlight + RestartEvery)
	return c, nil, nil, false
}

// probeHolder runs (start) or awaits a probe of holder, and reports
// whether the holder was found silent. A silent holder is closed (4000)
// and its established connections are orphans from then on, as when its
// socket closes; while the probe runs its connections are not extended
// (extendLeases). The wait is RestartProbe, plus at most a second for the
// ping's write; the silent holder's close runs apart, so that a write
// stuck on its dead path never adds to it.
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

// restartProbe is how long a holder has to answer the probe's ping.
func (h *Hub) restartProbe() time.Duration {
	if h.t.RestartProbe > 0 {
		return h.t.RestartProbe
	}
	return RestartProbe
}

// restartRefused ends a restart held while it was decided: restartAt
// stays, so the next is still RestartEvery away. The replaces window
// stays open (until connection.established or its 15 s): the asker's
// fallback is a full reconnect naming this connection in replaces, which
// must end it (a v4 engine, the budget, the relay). A connection taken
// from another socket is an orphan by then, which replaces ends anyway.
func (h *Hub) restartRefused(c *conn) {
	h.mu.Lock()
	c.restarting = false
	h.mu.Unlock()
}

// queueRestart hands connection.restart to b's restart worker, so that
// the socket's read loop goes on reading (its pongs included) while a
// probe waits: two sockets asking for each other's connections each still
// answer the other's ping. One restart at a time per socket, in order; a
// socket with restartQueue waiting gets the uniform refusal.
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

// restartQueue bounds the restarts one socket has waiting.
const restartQueue = 32

// forgetIf forgets c if it is still the record of its cid, and says so.
func (h *Hub) forgetIf(c *conn) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.conns[c.cid] != c {
		return false
	}
	delete(h.conns, c.cid)
	return true
}

// restartICE mints a restart's ICE servers as a new connection's are
// (ADR-0017 §8, R7): the relay allowance of the connection's own pool (the
// guest's shared pool for a connection under a share, the user's own
// otherwise) decides, and the credentials are charged to it. A relay-only
// connection with no relay to give is refused; any other gets STUN alone
// then. false: refused.
func (h *Hub) restartICE(ctx context.Context, c *conn) ([]wire.ICEServer, bool) {
	pool := turn.Own
	if c.shareID != "" {
		pool = turn.Shared
	}
	state, problem, err := h.relayDecision(ctx, c.userID, pool, c.transport)
	if err != nil || problem != "" {
		return nil, false
	}
	ice, _, problem, err := h.mintICE(ctx, c.userID, pool, c.machineID, c.transport, state)
	if err != nil || problem != "" {
		return nil, false
	}
	return ice, true
}

// disconnected relays the host's connection.disconnected to the socket
// that holds the connection, an established one, at most once in
// DisconnectedEvery (R9); an orphan's goes nowhere.
func (h *Hub) disconnected(a *engineSession, cid string) {
	now := time.Now()
	h.mu.Lock()
	c := h.conns[cid]
	ok := c != nil && c.machineID == a.machineID && c.browser != nil && !c.orphan && c.established &&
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
