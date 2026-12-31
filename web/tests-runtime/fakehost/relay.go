// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"net"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/pion/turn/v4"
)

const grantDelay = 400 * time.Millisecond

// refuseOnGrant: every connection is refused as the relay grants an allocation, whose answer is
// grantDelay on its way. The machine asks the relay for nothing, so each allocation is a browser's.
var refuseOnGrant atomic.Bool

type lateRelay struct{ net.PacketConn }

func (c lateRelay) WriteTo(p []byte, a net.Addr) (int, error) {
	if !refuseOnGrant.Load() {
		return c.PacketConn.WriteTo(p, a)
	}
	late := append([]byte(nil), p...)
	time.AfterFunc(grantDelay, func() { _, _ = c.PacketConn.WriteTo(late, a) })
	return len(p), nil
}

var relayEvents = turn.EventHandler{
	OnAllocationCreated: func(from, _ net.Addr, _, _, _ string, _ net.Addr, _ int) {
		logbook.add("relay", map[string]any{"from": from.String(), "event": "granted"})
		if !refuseOnGrant.Load() {
			return
		}
		controlsMu.Lock()
		defer controlsMu.Unlock()
		for _, c := range controls {
			for _, s := range c.all() {
				c.send(map[string]any{"type": "connection.error", "cid": s.cid, "code": "rejected", "reason": "lease"})
				s.close("failed")
			}
		}
	},
	OnAllocationDeleted: func(from, _ net.Addr, _, _, _ string) {
		logbook.add("relay", map[string]any{"from": from.String(), "event": "returned"})
	},
}

// POST /relay?refuse=on-grant|never
func relayAPI(w http.ResponseWriter, r *http.Request) {
	refuseOnGrant.Store(r.URL.Query().Get("refuse") == "on-grant")
	w.WriteHeader(http.StatusNoContent)
}
