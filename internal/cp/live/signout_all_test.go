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
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// S-01 (ADR-0007 §3.4): sign out everywhere, from another session of the
// user, revokes every session of the user and ends their connections
// within 5 s: the permit is revoked on the host and the other browser's
// signaling closes with 4001. Another user's connection is untouched.
func TestS01SignOutEverywhere(t *testing.T) {
	w := setup(t)
	sig := w.b.Signal()
	cr := establish(t, w, sig)
	jti := jti(t, cr.Permit)

	bob := w.h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bobSig := bob.Signal()

	elsewhere := w.h.NewBrowser() // Alice, in another browser
	elsewhere.Login("idp", cptest.Alice.Subject)
	start := time.Now()
	if r := elsewhere.Do(http.MethodPost, "/auth/logout-all", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout-all: %d %s", r.Status, r.Body)
	}
	deadline := 5 * time.Second
	for {
		v := w.ctl.Recv(deadline - time.Since(start))
		if v == nil {
			t.Fatal("SECURE: no policy.revoke for the connection within 5 s of sign out everywhere")
		}
		if pr, ok := v.(*wire.PolicyRevoke); ok {
			if len(pr.PermitIDs) != 1 || pr.PermitIDs[0] != jti {
				t.Fatalf("revoke %+v, want %s", pr, jti)
			}
			break
		}
	}
	if code := sig.CloseCode(deadline - time.Since(start)); code != wire.SignalingSessionEnded {
		t.Fatalf("SECURE: the other browser's signaling closed with %d, want 4001", code)
	}
	for _, b := range []*cptest.Browser{w.b, elsewhere} {
		if st, _, _ := b.Me(); st != http.StatusUnauthorized {
			t.Fatalf("SECURE: a session of the user survived: %d", st)
		}
	}
	// Bob's session and socket are untouched.
	if st, _, _ := bob.Me(); st != http.StatusOK {
		t.Fatalf("SECURE: another user's session ended: %d", st)
	}
	if code := bobSig.CloseCode(200 * time.Millisecond); code != 0 {
		t.Fatalf("SECURE: another user's signaling closed: %d", code)
	}
}
