// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"sync"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	// All that an engine has to say of one connection it is asked for or to restart: an offer, its
	// candidates, that it is established, and its end.
	SignalsPerRound = MaxSDPPerCID + MaxICEPerCID + 2
	// The engine gives a handshake up one deadline after the request reaches it. The other is for the
	// way there and back.
	RoundKept = 2 * protocol.HandshakeDeadline
)

// rounds is what an engine may still send because it was asked to. People who share the machine
// cause those messages, so its message limit, which ends the session for everyone, does not count
// them. A round outlives its connection: the engine is still answering one whose browser has left.
type rounds struct {
	mu   sync.Mutex
	left map[string]*round // cid
}

type round struct {
	signals int
	asked   time.Time
}

func (r *rounds) begin(cid string, now time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.left == nil {
		r.left = map[string]*round{}
	}
	for k, x := range r.left {
		if now.Sub(x.asked) >= RoundKept {
			delete(r.left, k)
		}
	}
	r.left[cid] = &round{signals: SignalsPerRound, asked: now}
}

func (r *rounds) take(msg any, now time.Time) bool {
	var cid string
	switch m := msg.(type) {
	case *wire.ConnectionOffer:
		cid = m.CID
	case *wire.ConnectionICE:
		cid = m.CID
	case *wire.ConnectionEstablished:
		cid = m.CID
	case *wire.ConnectionClosed:
		cid = m.CID
	case *wire.EngineConnectionError:
		cid = m.CID
	default:
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	x := r.left[cid]
	if x == nil || x.signals == 0 || now.Sub(x.asked) >= RoundKept {
		return false
	}
	x.signals--
	return true
}
