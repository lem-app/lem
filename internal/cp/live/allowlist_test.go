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
	"net/http"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The admin command runs in another process and cannot reach the hub: the
// next lease check (LeaseExtend, shortened here) ends the connections.
func TestDisallowEndsConnections(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	cr := establish(t, w, sig)
	w.h.MustAdmin("disallow", "idp", w.h.IdP.Issuer(), cptest.Alice.Subject)
	if st, _, _ := w.b.Me(); st != http.StatusUnauthorized {
		t.Fatalf("a disallowed user: /v1/me %d", st)
	}
	revokes(t, w.ctl, jti(t, cr.Permit))
	if c := cptest.Expect[wire.ConnectionClosed](t, sig, wait); c.Reason != "revoked" {
		t.Fatalf("closed %+v", c)
	}
}
