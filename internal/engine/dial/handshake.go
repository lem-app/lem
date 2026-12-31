// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package dial

import (
	"encoding/json"
	"fmt"

	"github.com/pion/webrtc/v4"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
)

// onFrame is called by the library's reader of the channel, one frame at a time.
func (c *conn) onFrame(data []byte) {
	f, err := swsp.ParseFrame(data)
	if err != nil {
		c.end(errProtocol)
		return
	}
	var m struct {
		Type    string `json:"type"`
		CID     string `json:"cid"`
		N       string `json:"n"`
		Version int    `json:"negotiated_version"`
	}
	if f.StreamID == 0 && (!f.IsSYN() || json.Unmarshal(f.Payload, &m) != nil) {
		c.end(errProtocol)
		return
	}
	switch {
	case c.sess != nil && f.StreamID == 0 && m.Type == "session.ping":
		c.push(hostPing(m.N))
	case c.sess != nil:
		c.sess.handle(f)
	case !c.greeted && f.StreamID == 0 && m.Type == "session.hello" && m.CID == c.cid:
		c.greeted = true
		connect, _ := json.Marshal(map[string]any{"type": "connect", "version": swsp.SWSPVersion})
		if err := c.channel.Send(swsp.BuildFrame(0, swsp.FlagSYN, connect)); err != nil {
			c.end(fmt.Errorf("%w: %w", errPathLost, err))
		}
	case c.greeted && f.StreamID == 0 && m.Type == "ready" && m.Version == swsp.SWSPVersion:
		s := newSession(c.channel, func() bool { return relayed(c.pc) }, c.d.cfg.Clock, func() { c.end(errIdle) })
		c.sess = s
		if !c.d.made(c) {
			s.end(ErrStopped)
			return
		}
		c.d.cfg.Logf("machine access %s: connected", c.rec.ID)
	default:
		c.end(fmt.Errorf("%w before the session was ready", errProtocol))
	}
}

func relayed(pc *webrtc.PeerConnection) bool {
	pair, err := pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	return err == nil && pair != nil && pair.Local != nil && pair.Remote != nil &&
		(pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay)
}
