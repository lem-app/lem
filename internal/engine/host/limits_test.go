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

package host

import (
	"encoding/json"
	"testing"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/session"
)

// stuckPOST opens an upload the upstream reads without end: no FIN, so the
// stream stays open, holding its slot.
func stuckPOST(b *browser, stream uint32) {
	b.send(stream, swsp.FlagSYN, []byte(`{"type":"http","resource":"`+appA+`","method":"POST","pathname":"/echo"}`))
}

// resetOf waits for the stream_reset of stream.
func resetOf(b *browser, stream uint32) swsp.StreamReset {
	b.h.t.Helper()
	for {
		f := b.next()
		if f.StreamID == 0 && controlType(f) == swsp.ControlStreamReset {
			var r swsp.StreamReset
			_ = json.Unmarshal(f.Payload, &r)
			if r.StreamID == stream {
				return r
			}
		}
	}
}

// ADR-0004 §6.5 as the engine wires it (review integration-go-2, J14, F1):
// the engine-wide app budget spans connections, so two app connections
// together get no more streams than it allows; and a terminal connection is
// outside it, so a full app budget refuses no terminal stream.
func TestEngineBudgetSpansAppConnectionsAndSparesTerminals(t *testing.T) {
	budget := session.NewBudget(3, session.EngineMaxQueuedBytes)
	h := newHarness(t, harnessOpts{hooks: hooks{engineStreams: budget}})
	b1 := h.establish(browserOpts{res: appA})
	b2 := h.establish(browserOpts{res: appA})
	stuckPOST(b1, 1)
	stuckPOST(b1, 3)
	waitUntil(t, "two app streams held", func() bool { n, _ := budget.Held(); return n == 2 })
	stuckPOST(b2, 1)
	waitUntil(t, "three app streams held", func() bool { n, _ := budget.Held(); return n == 3 })
	stuckPOST(b2, 3)
	if r := resetOf(b2, 3); r.Code != "busy" || r.Message != "busy" {
		t.Fatalf("SECURE: a fourth app stream across two connections: %+v", r)
	}
	// The engine's app budget is full; a terminal still opens.
	bt := h.establish(browserOpts{res: trmA})
	if _, reset := bt.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("SECURE: a full app budget refused a terminal: %+v", reset)
	}
	if n, _ := budget.Held(); n != 3 {
		t.Fatalf("the terminal was counted in the app budget: %d", n)
	}
}

// Every connection to one resource shares its budget: an app open in many
// tabs exhausts only itself (ADR-0004 §6.5).
func TestResourceBudgetSpansItsConnections(t *testing.T) {
	rb := session.NewBudget(2, session.ResourceMaxQueuedBytes) // only appA connects
	h := newHarness(t, harnessOpts{hooks: hooks{resourceBudget: func() *session.Budget { return rb }}})
	b1 := h.establish(browserOpts{res: appA})
	b2 := h.establish(browserOpts{res: appA})
	stuckPOST(b1, 1)
	stuckPOST(b1, 3)
	waitUntil(t, "two streams of appA held", func() bool { n, _ := rb.Held(); return n == 2 })
	stuckPOST(b2, 1)
	if r := resetOf(b2, 1); r.Code != "busy" || r.Message != "busy" {
		t.Fatalf("SECURE: a third stream of one app across two connections: %+v", r)
	}
}

// closeConn closes the engine's end of cid, as a lease end or the browser's
// close does.
func closeConn(h *harness, cid string) {
	h.engine.mu.Lock()
	hc := h.engine.conns[cid]
	h.engine.mu.Unlock()
	if hc == nil {
		h.t.Fatalf("no connection %s", cid)
	}
	hc.close(closeLease)
}

// The per-resource budgets are only those of resources connected now: an
// entry goes with its resource's last connection (review alpha-followups-1).
func TestResourceBudgetGoesWithItsLastConnection(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	b1 := h.establish(browserOpts{res: appA})
	b2 := h.establish(browserOpts{res: appA})
	bt := h.establish(browserOpts{res: trmA})
	if n := h.engine.heldResourceBudgets(); n != 2 {
		t.Fatalf("%d resource budgets held for two resources", n)
	}
	closeConn(h, b1.cid)
	if n := h.engine.heldResourceBudgets(); n != 2 {
		t.Fatalf("appA's budget went with one of its two connections: %d", n)
	}
	closeConn(h, b2.cid)
	closeConn(h, bt.cid)
	if n := h.engine.heldResourceBudgets(); n != 0 {
		t.Fatalf("%d resource budgets kept after every connection closed", n)
	}
}
