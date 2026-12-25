// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (w *sworld) meAgentView(b *cptest.Browser) bool {
	w.t.Helper()
	r := b.Do(http.MethodGet, "/v1/me", nil)
	on := cptest.Body[wire.MeResponse](w.t, r, "me.response").AgentView
	if !on && bytes.Contains(r.Body, []byte("agent_view")) {
		w.t.Fatalf("off is said, not absent: %s", r.Body)
	}
	return on
}

// What an engine at version 7 is told when it connects.
func (w *sworld) engineTold(m *cptest.Machine) bool {
	w.t.Helper()
	ctl := m.AgentView().Connect(w.t, w.h)
	if m.Negotiated != wire.VersionAgentView {
		w.t.Fatalf("negotiated %d", m.Negotiated)
	}
	on := cptest.Expect[wire.AgentView](w.t, ctl, wait).On
	if m == w.m {
		w.ctl = ctl
		w.snap()
	}
	return on
}

func TestAgentViewPerAccount(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	bobs := cptest.EnrollMachine(t, w.bob, w.h.NewEngine("192.0.2.11"))
	if !w.meAgentView(w.alice) || !w.engineTold(w.m) {
		t.Fatal("off by default")
	}
	out := w.h.MustAdmin("entitle", w.aliceID, "agent_view=off", "--note", "test")
	if !strings.Contains(out, "agent_view is off (it was on)") || strings.Contains(out, "nothing in this release enforces") {
		t.Fatalf("entitle: %s", out)
	}
	if w.meAgentView(w.alice) || w.engineTold(w.m) {
		t.Fatal("still on for the account it was turned off for")
	}
	if !w.meAgentView(w.bob) || !w.engineTold(bobs) {
		t.Fatal("off for another account")
	}
	w.h.MustAdmin("entitle", w.aliceID, "agent_view=default")
	if !w.meAgentView(w.alice) || !w.engineTold(w.m) {
		t.Fatal("still off after the override was removed")
	}
	// Bob, a guest who may type on Alice's terminal, gets nothing of hers where his own is off.
	w.h.MustAdmin("entitle", w.bobID, "agent_view=off", "--note", "test")
	w.guest(w.bob.Signal(), w.share(trm, "terminal.typist"))
	if w.meAgentView(w.bob) || w.engineTold(bobs) {
		t.Fatal("on for a guest who had it turned off")
	}
	if !w.meAgentView(w.alice) {
		t.Fatal("off for the owner whose guest had it turned off")
	}
}

// An engine below 7 closes its session on a message it does not know.
func TestAgentViewNotToldToAnOlderEngine(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	w.ctl = w.m.Update().Connect(t, w.h)
	if w.m.Negotiated != wire.VersionUpdate {
		t.Fatalf("negotiated %d", w.m.Negotiated)
	}
	for end := time.Now().Add(300 * time.Millisecond); time.Now().Before(end); {
		if v, ok := w.ctl.Recv(time.Until(end)).(*wire.AgentView); ok {
			t.Fatalf("told %+v", v)
		}
	}
}
