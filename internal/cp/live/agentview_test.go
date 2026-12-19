// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"net/http"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Whether /v1/me says the agent view is on, and whether the account's own terminal permit does.
func (w *sworld) agentView(b *cptest.Browser, resource string) (me, permit bool) {
	w.t.Helper()
	r := b.Do(http.MethodGet, "/v1/me", nil)
	me = cptest.Body[wire.MeResponse](w.t, r, "me.response").AgentView
	if !me && bytes.Contains(r.Body, []byte("agent_view")) {
		w.t.Fatalf("off is said, not absent: %s", r.Body)
	}
	cr := cptest.Body[wire.ConnectionCreateResponse](w.t, b.Connections(w.m.ID, resource, "auto"), "connection.create.response")
	v, has := claims(w.t, cr.Permit)["agv"]
	if has && v != true {
		w.t.Fatalf("agv is %v", v)
	}
	return me, has
}

func TestAgentViewPerAccount(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	w.ctl = w.m.AgentView().Connect(t, w.h)
	w.snap()
	if w.m.Negotiated != wire.VersionAgentView {
		t.Fatalf("negotiated %d", w.m.Negotiated)
	}
	if me, permit := w.agentView(w.alice, trm); me || permit {
		t.Fatalf("by default: me %v, permit %v", me, permit)
	}
	// What a page adds to its request turns nothing on.
	body := map[string]any{"user_id": w.aliceID, "machine_id": w.m.ID, "resource": trm, "transport": "auto",
		"fp_b": strings.Repeat("A", 43), "agent_view": true}
	if r := w.alice.Do(http.MethodPost, "/v1/connections", body); r.Status != http.StatusBadRequest {
		t.Fatalf("a request naming agent_view: %d %s", r.Status, r.Body)
	}

	out := w.h.MustAdmin("entitle", w.aliceID, "agent_view=on", "--note", "test")
	if !strings.Contains(out, "agent_view is on (it was off)") || strings.Contains(out, "nothing in this release enforces") {
		t.Fatalf("entitle: %s", out)
	}
	if me, permit := w.agentView(w.alice, trm); !me || !permit {
		t.Fatalf("turned on: me %v, permit %v", me, permit)
	}
	if me := cptest.Body[wire.MeResponse](t, w.bob.Do(http.MethodGet, "/v1/me", nil), "me.response"); me.AgentView {
		t.Fatal("on for another account")
	}

	// A guest who may type, of an account that has it on, and who has it on too.
	s := w.share(trm, "terminal.typist")
	w.h.MustAdmin("entitle", w.bobID, "agent_view=on", "--note", "test")
	if c := claims(t, w.guest(w.bob.Signal(), s).Permit); c["act"] != "terminal.attach" || c["agv"] != nil {
		t.Fatalf("a guest's permit: %v", c)
	}

	w.h.MustAdmin("entitle", w.aliceID, "agent_view=default")
	if me, permit := w.agentView(w.alice, trm); me || permit {
		t.Fatalf("turned off: me %v, permit %v", me, permit)
	}
}

// An engine before the claim refuses a permit that carries it, so it gets one without.
func TestAgentViewClaimNotToAnOlderEngine(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	w.h.MustAdmin("entitle", w.aliceID, "agent_view=on", "--note", "test")
	w.ctl = w.m.Update().Connect(t, w.h)
	w.snap()
	if w.m.Negotiated != wire.VersionUpdate {
		t.Fatalf("negotiated %d", w.m.Negotiated)
	}
	if me, permit := w.agentView(w.alice, trm); !me || permit {
		t.Fatalf("me %v, permit %v", me, permit)
	}
}
