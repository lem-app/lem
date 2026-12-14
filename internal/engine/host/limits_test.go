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

// No FIN, so the stream stays open, holding its slot.
func stuckPOST(b *browser, stream uint32) {
	b.send(stream, swsp.FlagSYN, []byte(`{"type":"http","resource":"`+appA+`","method":"POST","pathname":"/echo"}`))
}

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

func TestEngineBudgetSpansAppConnectionsAndSparesTerminals(t *testing.T) {
	parallel(t)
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
		t.Fatalf("a fourth app stream across two connections: %+v", r)
	}
	bt := h.establish(browserOpts{res: trmA})
	if _, reset := bt.open(1, terminalSYN(trmA)); reset != nil {
		t.Fatalf("a full app budget refused a terminal: %+v", reset)
	}
	if n, _ := budget.Held(); n != 3 {
		t.Fatalf("the terminal was counted in the app budget: %d", n)
	}
}

func TestResourceBudgetSpansItsConnections(t *testing.T) {
	parallel(t)
	rb := session.NewBudget(2, session.ResourceMaxQueuedBytes) // only appA connects
	h := newHarness(t, harnessOpts{hooks: hooks{resourceBudget: func() *session.Budget { return rb }}})
	b1 := h.establish(browserOpts{res: appA})
	b2 := h.establish(browserOpts{res: appA})
	stuckPOST(b1, 1)
	stuckPOST(b1, 3)
	waitUntil(t, "two streams of appA held", func() bool { n, _ := rb.Held(); return n == 2 })
	stuckPOST(b2, 1)
	if r := resetOf(b2, 1); r.Code != "busy" || r.Message != "busy" {
		t.Fatalf("a third stream of one app across two connections: %+v", r)
	}
}

func closeConn(h *harness, cid string) {
	h.engine.mu.Lock()
	hc := h.engine.conns[cid]
	h.engine.mu.Unlock()
	if hc == nil {
		h.t.Fatalf("no connection %s", cid)
	}
	hc.close(closeLease)
}

func TestResourceBudgetGoesWithItsLastConnection(t *testing.T) {
	parallel(t)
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
