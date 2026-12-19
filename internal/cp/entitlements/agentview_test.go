// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package entitlements_test

import (
	"context"
	"testing"

	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/entitlements"
)

func TestAgentViewOffUnlessSet(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	user(t, db, "a", "u_A")
	user(t, db, "b", "u_B")
	for name, l := range map[string]*entitlements.Lookup{
		"plans": newLookup(t, db, metered(0)), "no plans": newLookup(t, db, &config.Config{})} {
		override(t, db, "u_A", "agent_view", 0)
		if l.AgentView(ctx, "u_A") || l.AgentView(ctx, "u_B") || l.AgentView(ctx, "u_nobody") {
			t.Errorf("%s: on without being turned on", name)
		}
		override(t, db, "u_A", "agent_view", 1)
		if !l.AgentView(ctx, "u_A") || l.AgentView(ctx, "u_B") {
			t.Errorf("%s: not on for that account alone", name)
		}
		// Values the key does not take.
		for _, v := range []int64{2, entitlements.Unlimited} {
			override(t, db, "u_A", "agent_view", v)
			if l.AgentView(ctx, "u_A") {
				t.Errorf("%s: on for the stored value %d", name, v)
			}
		}
	}
	var none *entitlements.Lookup
	if none.AgentView(ctx, "u_A") {
		t.Error("on without a lookup")
	}
	l := newLookup(t, db, metered(0))
	override(t, db, "u_A", "agent_view", 1)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if l.AgentView(ctx, "u_A") {
		t.Error("on when the database cannot be read")
	}
}
