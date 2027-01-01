// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package dial

import (
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/pion/webrtc/v4"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The rules of a browser's restart, whose numbers are the dashboard's (runtime/connection.ts).
const (
	restartStart    = 12 * time.Second
	restartAccept   = 4 * time.Second
	restartTimeout  = 10 * time.Second
	restartEvery    = 5 * time.Second
	restartsMost    = 6
	restartsWithin  = 300 * time.Second
	restartServers  = "its servers"
	restartOffer    = "its offer"
	restartAnswered = "the other machine's question"
)

// restart is the looking for a new path when the one there is stops answering.
type restart struct {
	// Since when the path is in doubt.
	lost  bool
	since time.Duration
	asked []time.Duration
	// What the round under way waits for; empty with none.
	waits string
	// Of the timer that counts now: one stopped too late says nothing.
	timer due
	stop  func() bool
}

func (c *conn) take(v any) error {
	switch m := v.(type) {
	case *wire.PeerICE:
		return c.onRemote(m)
	case iceState:
		return c.onState(webrtc.ICEConnectionState(m))
	case back:
		return c.mend()
	case due:
		if m != c.restart.timer {
			return nil
		}
		if c.restart.waits != "" {
			return fmt.Errorf("%w: a restart waited too long for %s", errPathLost, c.restart.waits)
		}
		return c.mend()
	case *wire.PeerRestart:
		if c.restart.waits != restartServers {
			return ended(v)
		}
		c.servers = m.ICEServers
		c.await(restartOffer, restartTimeout)
		return nil
	case *wire.PeerOffer:
		if c.restart.waits != restartOffer {
			return ended(v)
		}
		return c.reanswer(m)
	case hostPing:
		return c.pong(string(m))
	}
	return ended(v)
}

func (c *conn) onRemote(m *wire.PeerICE) error {
	c.iceIn++
	switch {
	case c.iceIn > wire.MaxICEPerCID:
		return fmt.Errorf("%w: more than %d candidates", errSignaling, wire.MaxICEPerCID)
	case m.Candidate == "":
	case !c.answered || c.restart.waits == restartOffer:
		c.early = append(c.early, m.Candidate)
	default:
		c.addICE(m.Candidate)
	}
	return nil
}

func (c *conn) addICE(candidate string) {
	mid, line := wire.ICEMid, uint16(wire.ICEMLineIndex)
	if err := c.pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: candidate, SDPMid: &mid, SDPMLineIndex: &line}); err != nil {
		c.d.cfg.Logf("machine access %s: a candidate was not taken", c.rec.ID)
	}
}

func (c *conn) onState(s webrtc.ICEConnectionState) error {
	switch s {
	case webrtc.ICEConnectionStateFailed:
		return errPathLost
	case webrtc.ICEConnectionStateDisconnected:
		if c.d.isMade(c) && !c.restart.lost {
			c.restart.lost, c.restart.since = true, c.d.cfg.Clock.Now()
			return c.mend()
		}
	case webrtc.ICEConnectionStateConnected:
		if c.restart.waits == "" {
			c.found()
		}
	}
	return nil
}

func (c *conn) found() {
	c.restart.lost, c.restart.waits = false, ""
	c.wake(0)
}

// wake has the timer say due after d, in place of what it was to say; 0 is never.
func (c *conn) wake(d time.Duration) {
	if c.restart.stop != nil {
		c.restart.stop()
		c.restart.stop = nil
	}
	c.restart.timer++
	if n := c.restart.timer; d > 0 {
		c.restart.stop = c.d.cfg.Clock.AfterFunc(d, func() { c.push(n) })
	}
}

func (c *conn) await(what string, most time.Duration) {
	c.restart.waits = what
	c.wake(most)
}

// mend asks for a restart if the path is in doubt and one may be asked for now.
func (c *conn) mend() error {
	r := &c.restart
	if !r.lost || r.waits != "" {
		return nil
	}
	now := c.d.cfg.Clock.Now()
	left := r.since + restartStart - now
	r.asked = slices.DeleteFunc(r.asked, func(at time.Duration) bool { return now-at >= restartsWithin })
	if left <= 0 || len(r.asked) >= restartsMost {
		return errPathLost
	}
	if n := len(r.asked); n > 0 && now-r.asked[n-1] < restartEvery {
		c.wake(min(left, r.asked[n-1]+restartEvery-now))
		return nil
	}
	if !c.d.isOnline() {
		c.wake(left)
		return nil
	}
	r.asked = append(r.asked, now)
	c.iceIn, c.early = 0, nil
	c.await(restartServers, restartAccept)
	c.send(&wire.PeerRestart{Envelope: c.d.cfg.Envelope(), CID: c.cid})
	return nil
}

// reanswer answers a restart's offer, which the same machine signed and which names the same
// certificate.
func (c *conn) reanswer(m *wire.PeerOffer) error {
	fp, err := c.verify(m)
	if err != nil {
		return err
	}
	if !fp.Equal(c.far) {
		return errCertificate
	}
	servers := c.servers
	// A restart gathers once, and while the connection holds what it had: the relay is asked for one address.
	if first, fallback, ok := wire.RelayTiers(servers); ok {
		if c.net.UDPAnswers(servers, c.ctx.Done()) {
			servers = first
		} else if c.relay() {
			servers = fallback
		}
	}
	conf := c.pc.GetConfiguration()
	conf.ICEServers = iceServers(servers)
	if err := c.pc.SetConfiguration(conf); err != nil {
		return fmt.Errorf("dial: restart: %w", err)
	}
	if err := c.net.Refresh(c.ctx.Done()); err != nil {
		return err
	}
	c.gather()
	sdp, err := c.describe(m.SDP)
	if err != nil {
		return err
	}
	c.restart.waits = restartAnswered
	return c.sendAnswer(sdp, false)
}

// pong says that the connection carries data again: the end of a round, at which the other machine
// asks once. A session.ping with no n is its proof of the path and no question.
func (c *conn) pong(n string) error {
	if n == "" || c.restart.waits != restartAnswered {
		return nil
	}
	b, err := json.Marshal(map[string]string{"type": "session.pong", "n": n})
	if err != nil {
		return err
	}
	c.found()
	return c.channel.Send(swsp.BuildFrame(0, swsp.FlagSYN|swsp.FlagFIN, b))
}
