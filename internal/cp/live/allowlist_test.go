// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"net/http"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// `lem-control admin disallow`, run beside the server
// in another process (it cannot reach the hub), makes the user's next
// request unauthenticated and ends their connections at the next lease
// check (LeaseExtend: 120 s in production, shortened here), with a
// policy.revoke to the host.
func TestDisallowEndsConnections(t *testing.T) {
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
