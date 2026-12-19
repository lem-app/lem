// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol/wire"
)

func TestAgentViewHeldFromTheLastWord(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{backoffMin: 300 * time.Millisecond,
		cp: func(cp *fakeCP) { cp.helloAckProto = wire.VersionAgentView }})
	on := func() bool { return h.engine.AgentView() }
	off := func() bool { return !on() }
	// Ends the session and returns once the engine has no session, then once it has the next.
	reconnect := func(proto int) {
		t.Helper()
		want := on()
		old := h.session()
		h.cp.mu.Lock()
		h.cp.helloAckProto = proto
		h.cp.mu.Unlock()
		old.close(wire.CloseReauth)
		waitUntil(t, "the session to end", func() bool {
			h.engine.mu.Lock()
			defer h.engine.mu.Unlock()
			return h.engine.ctrl == nil
		})
		if on() != want {
			t.Fatalf("with no session: on %v, was %v", on(), want)
		}
		h.nextSession()
		waitUntil(t, "the next session", func() bool {
			h.engine.mu.Lock()
			defer h.engine.mu.Unlock()
			return h.engine.ctrl != nil
		})
	}
	if on() {
		t.Fatal("on before the control plane said so")
	}
	h.session().send(&wire.AgentView{Envelope: env(), On: true})
	waitUntil(t, "on", on)
	reconnect(wire.VersionAgentView)
	if !on() {
		t.Fatal("a reconnect turned it off before the control plane spoke")
	}
	h.session().send(&wire.AgentView{Envelope: env(), On: false})
	waitUntil(t, "off when told", off)
	h.session().send(&wire.AgentView{Envelope: env(), On: true})
	waitUntil(t, "on again", on)
	reconnect(wire.VersionUpdate)
	waitUntil(t, "off under a control plane that never says", off)
}
