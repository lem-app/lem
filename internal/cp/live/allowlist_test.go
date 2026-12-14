// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
