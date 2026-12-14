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

package live_test

import (
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A guest connection's lease is checked against one engine session and
// extended on that same session: an engine session too old for the guest
// that attaches between the check (made while no session was routable)
// and the send is never sent the extension. The race is made certain by
// reconnecting the engine inside the hook between check and send.
func TestLeaseExtendRace(t *testing.T) {
	parallel(t)
	for _, tc := range []struct {
		name    string
		setup   func(t *testing.T) (*sworld, wire.ShareView)
		tooOld  func(m *cptest.Machine)
		version int
	}{
		{"app guest, session at 3", func(t *testing.T) (*sworld, wire.ShareView) {
			w := appSetup(t, wire.VersionAppSharing, false)
			return w, w.share(app1, use)
		}, func(m *cptest.Machine) { m.Discovery() }, wire.VersionDiscovery},
		{"terminal guest, session at 1", func(t *testing.T) (*sworld, wire.ShareView) {
			w := sharingSetup(t, false)
			return w, w.share(trm, "terminal.viewer")
		}, func(m *cptest.Machine) { m.Proto = []int{wire.Version} }, wire.Version},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w, s := tc.setup(t)
			sig := w.bob.Signal()
			cr := w.guest(sig, s)
			w.offline()
			tc.tooOld(w.m)
			ctl := make(chan *cptest.Socket, 1)
			var armed atomic.Bool
			armed.Store(true)
			w.h.Core.Hub.LeaseChecked(func() {
				if !armed.CompareAndSwap(true, false) {
					return
				}
				s := w.m.Connect(t, w.h)
				// hello_ack comes before attach: wait until the session is
				// the one a lookup now finds.
				for deadline := time.Now().Add(2 * time.Second); !w.h.Core.Hub.Online(w.m.ID) && time.Now().Before(deadline); {
					time.Sleep(time.Millisecond)
				}
				ctl <- s
			})
			var c *cptest.Socket
			select {
			case c = <-ctl:
			case <-time.After(5 * time.Second):
				t.Fatal("no lease check ran while the machine was offline")
			}
			if w.m.Negotiated != tc.version || !w.h.Core.Hub.Online(w.m.ID) {
				t.Fatalf("negotiated %d (want %d), online %v", w.m.Negotiated, tc.version, w.h.Core.Hub.Online(w.m.ID))
			}
			for deadline := time.Now().Add(400 * time.Millisecond); ; {
				v := c.Recv(time.Until(deadline))
				if v == nil {
					break
				}
				if le, ok := v.(*wire.LeaseExtend); ok && le.CID == cr.CID {
					t.Fatalf("the guest's lease extended on a session at %d its check never saw", tc.version)
				}
			}
		})
	}
}
