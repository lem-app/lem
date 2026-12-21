// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

//go:build e2e

package probe

import (
	"net/http"
	"testing"

	"github.com/lem-app/lem/internal/protocol/wire"
)

func AppDiscover(machineID string) *wire.AppDiscover {
	return &wire.AppDiscover{Key: ULID(), Kind: "app.discover", Target: wire.Ref{Kind: "machine", ID: machineID}}
}

// The list comes back inside the machine's sealed, signed reply: Operation opens nothing else.
func TestAppDiscover(t *testing.T) {
	setup(t)
	sig := aliceFor(t).Signal()
	m := world.machines["b"]
	r, st, code := sig.Operation(m, AppDiscover(m))
	if r == nil || r.State != "succeeded" || r.Discovery == nil {
		t.Fatalf("app.discover: %+v (%d %s)", r, st, code)
	}
	d := r.Discovery
	// The list itself is never logged: only the one entry this test owns.
	var found *wire.DiscoveredListener
	for i, l := range d.Listeners {
		if l.Port == 8082 {
			found = &d.Listeners[i]
		}
	}
	if found == nil || found.Foreign || found.Addr != "127.0.0.1" || found.Title != "lem e2e testapp" {
		t.Fatalf("8082: %+v (of %d listed)", found, len(d.Listeners))
	}

	b := NewBrowser(t, top)
	b.Login(bob)
	bsig := b.Signal()
	if r, st, _ := bsig.Operation(m, AppDiscover(m)); r != nil || st != http.StatusNotFound {
		t.Fatalf("another account's app.discover on alice's machine: %+v %d", r, st)
	}
}
