// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func oldHolderEnv(t *testing.T) (*env, string) {
	t.Helper()
	e := newEnv(t)
	e.hold.lacks = []string{"agents"}
	return e, e.createTerminal("work")
}

func (h *testHolder) restarted() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.restarts
}

// The owner's restart ends the older holder and its terminals. Asked again, it ends nothing: the
// holder now is this release's.
func TestTerminalsRestart(t *testing.T) {
	parallel(t)
	e, _ := oldHolderEnv(t)
	inv, ok := e.m.Snapshot()
	if !ok || !slices.Equal(inv.TerminalsLack, []string{"agents"}) {
		t.Fatalf("the inventory says the terminals lack %q", inv.TerminalsLack)
	}
	if o := e.op("r1", resource.OpTerminalsRestart, machine, `{}`); o.State != resource.OpSucceeded || e.hold.restarted() != 1 {
		t.Fatalf("restart: %+v %v, %d restarts", o, o.Error, e.hold.restarted())
	}
	if inv, _ := e.m.Snapshot(); inv.TerminalsLack != nil || len(e.hold.terminals()) != 0 {
		t.Fatalf("after it: lacks %q, terminals %q", inv.TerminalsLack, e.hold.terminals())
	}
	id := e.createTerminal("after")
	if o := e.op("r2", resource.OpTerminalsRestart, machine, `{}`); o.State != resource.OpSucceeded || e.hold.restarted() != 1 || !slices.Equal(e.hold.terminals(), []string{id}) {
		t.Fatalf("restart of a holder that lacks nothing: %+v, %d restarts, terminals %q", o, e.hold.restarted(), e.hold.terminals())
	}
}

// Whatever let these through to the engine's resource side, none ends a terminal.
func TestTerminalsRestartRefused(t *testing.T) {
	parallel(t)
	e, id := oldHolderEnv(t)
	bent := func(bend func(*protocol.Grant)) protocol.Grant {
		g := e.grant(machine, protocol.ActTerminalsRestart)
		bend(&g)
		return g
	}
	raw, req := doc(t, "v13", resource.OpTerminalsRestart, machine, `{}`)
	for name, o := range map[string]Outcome{
		"a guest":                    e.apply(bent(func(g *protocol.Grant) { g.Principal, g.Via = guest, shrA }), "g1", resource.OpTerminalsRestart, machine, `{}`),
		"another account":            e.apply(bent(func(g *protocol.Grant) { g.Principal = guest }), "g2", resource.OpTerminalsRestart, machine, `{}`),
		"a share's permit":           e.apply(bent(func(g *protocol.Grant) { g.Via = shrA }), "g3", resource.OpTerminalsRestart, machine, `{}`),
		"another machine's":          e.apply(bent(func(g *protocol.Grant) { g.Machine = "m_other" }), "g4", resource.OpTerminalsRestart, machine, `{}`),
		"a permit to make terminals": e.apply(e.grant(machine, protocol.ActTerminalCreate), "g5", resource.OpTerminalsRestart, machine, `{}`),
		"a permit to type":           e.apply(e.grant(trm(id), protocol.ActTerminalAttach), "g6", resource.OpTerminalsRestart, machine, `{}`),
		"a session below version 14": e.m.applyOperation(context.Background(), e.grant(machine, protocol.ActTerminalsRestart), raw, req, wire.VersionLockNames, nil),
	} {
		if o.State == resource.OpSucceeded || o.Error == nil {
			t.Errorf("%s: %+v", name, o)
		}
	}
	if e.hold.restarted() != 0 || !slices.Equal(e.hold.terminals(), []string{id}) {
		t.Fatalf("%d restarts, terminals %q", e.hold.restarted(), e.hold.terminals())
	}
}

// A new run of the holder is told at once: the inventory says what the one before it lacked.
func TestHolderRunSendsTheInventory(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	for drained := false; !drained; {
		select {
		case <-e.m.Changes():
		case <-time.After(1500 * time.Millisecond):
			drained = true
		}
	}
	e.hold.mu.Lock()
	f := e.hold.onRun
	e.hold.mu.Unlock()
	f(ptyholder.Info{})
	select {
	case <-e.m.Changes():
	case <-time.After(10 * time.Second):
		t.Fatal("no inventory follows a new run")
	}
}
