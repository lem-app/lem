// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"sync"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The engine gives a handshake up one deadline after the request reaches it. The other is for the
// way there and back.
const RoundKept = 2 * protocol.HandshakeDeadline

// rounds is what an engine may still send because it was asked to connect or to restart. People who
// share the machine cause those messages, so its message limit, which ends the session for everyone,
// does not count them. A round outlives its connection, since the engine is still answering one whose
// browser has left, and it outlives the next restart, since what it covers may not have been read yet.
type rounds struct {
	mu    sync.Mutex
	asked map[string][]*round // cid, oldest first
}

type round struct {
	at   time.Time
	left [signalKinds]int
}

type signalKind int

const (
	offerSignal signalKind = iota
	iceSignal
	establishedSignal
	endSignal
	signalKinds
)

func (r *rounds) begin(cid string, now time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.asked == nil {
		r.asked = map[string][]*round{}
	}
	for k, xs := range r.asked {
		for len(xs) > 0 && now.Sub(xs[0].at) >= RoundKept {
			xs = xs[1:]
		}
		if len(xs) == 0 {
			delete(r.asked, k)
		} else {
			r.asked[k] = xs
		}
	}
	r.asked[cid] = append(r.asked[cid], &round{at: now, left: [signalKinds]int{
		offerSignal: MaxSDPPerCID, iceSignal: MaxICEPerCID, establishedSignal: 1, endSignal: 1}})
}

// size is the message's as it was sent.
func (r *rounds) take(msg any, size int, now time.Time) bool {
	cid, kind, ok := signalOf(msg)
	if !ok || size > wire.SignalBytes {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, x := range r.asked[cid] {
		if x.left[kind] > 0 && now.Sub(x.at) < RoundKept {
			x.left[kind]--
			return true
		}
	}
	return false
}

func signalOf(msg any) (cid string, kind signalKind, ok bool) {
	switch m := msg.(type) {
	case *wire.ConnectionOffer:
		return m.CID, offerSignal, true
	case *wire.ConnectionICE:
		return m.CID, iceSignal, true
	case *wire.ConnectionEstablished:
		return m.CID, establishedSignal, true
	case *wire.ConnectionClosed:
		return m.CID, endSignal, true
	case *wire.EngineConnectionError:
		return m.CID, endSignal, true
	}
	return "", 0, false
}
