// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package entitlements_test

import (
	"context"
	"testing"

	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/entitlements"
)

func TestAgentViewOnUnlessTurnedOff(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	user(t, db, "a", "u_A")
	user(t, db, "b", "u_B")
	for name, l := range map[string]*entitlements.Lookup{
		"plans": newLookup(t, db, metered(0)), "no plans": newLookup(t, db, &config.Config{})} {
		if !l.AgentView(ctx, "u_B") {
			t.Errorf("%s: off without being turned off", name)
		}
		if l.AgentView(ctx, "u_nobody") {
			t.Errorf("%s: on for no account", name)
		}
		override(t, db, "u_A", "agent_view", 0)
		if l.AgentView(ctx, "u_A") || !l.AgentView(ctx, "u_B") {
			t.Errorf("%s: not off for that account alone", name)
		}
		override(t, db, "u_A", "agent_view", 1)
		if !l.AgentView(ctx, "u_A") {
			t.Errorf("%s: off for the account it is stored on for", name)
		}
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
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if l.AgentView(ctx, "u_A") {
		t.Error("on when the database cannot be read")
	}
}
