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
	"slices"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// SECURE: a connection in its handshake whose signaling socket closes is
// forgotten, and its permit revoked on its engine: its answer may be sent
// already, and the handshake may complete without signaling. Without the
// revocation the engine would hold a connection, for up to its lease, that
// no sign-out, disabled user or tab session's end finds, and a guest's
// would count towards no limit.
func TestClosedSocketRevokesItsHandshakes(t *testing.T) {
	for _, tc := range []struct {
		name string
		open func(w *sworld) (*cptest.Socket, string, string)
	}{
		{"the owner's", func(w *sworld) (*cptest.Socket, string, string) {
			sig := w.alice.Signal()
			cr, jti := w.opened(sig, w.alice.Connections(w.m.ID, trm, "auto"), false)
			return sig, cr.CID, jti
		}},
		{"a guest's", func(w *sworld) (*cptest.Socket, string, string) {
			s := w.share(trm, "terminal.viewer")
			sig := w.bob.Signal()
			cr, jti := w.opened(sig, w.bob.GuestConnection(s.ID, w.m.ID, s.Resource, "auto"), false)
			return sig, cr.CID, jti
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := restartSetup(t, noLeaseRounds)
			sig, cid, jti := tc.open(w)
			w.ctl.Drain()
			sig.Close()
			_, permits := revocations(w.ctl, time.Second)
			if !slices.Contains(permits, jti) {
				t.Fatalf("SECURE: the closed socket's handshake was not revoked on its engine: %v", permits)
			}
			if w.h.Core.Hub.HoldsConn(cid) {
				t.Fatal("the closed socket's handshake is still held")
			}
			// The engine's late connection.established changes nothing.
			w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
			time.Sleep(100 * time.Millisecond)
			if w.h.Core.Hub.HoldsConn(cid) {
				t.Fatal("a late connection.established brought the record back")
			}
		})
	}
}

// An established connection whose socket closes is an orphan (ADR-0017
// R10), kept for a restart: its permit is not revoked.
func TestClosedSocketKeepsItsEstablishedAsOrphans(t *testing.T) {
	w := restartSetup(t, noLeaseRounds)
	sig := w.alice.Signal()
	cid, jti := w.own(sig, "auto")
	w.ctl.Drain()
	w.orphaned(sig, cid)
	if _, permits := revocations(w.ctl, 500*time.Millisecond); slices.Contains(permits, jti) {
		t.Fatalf("an orphan's permit was revoked: %v", permits)
	}
	if !w.h.Core.Hub.Orphan(cid) {
		t.Fatal("the established connection is no orphan")
	}
}
