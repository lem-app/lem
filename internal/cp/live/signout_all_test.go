// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Sign out everywhere, from another session of the
// user, revokes every session of the user and ends their connections
// within 5 s: the permit is revoked on the host and the other browser's
// signaling closes with 4001. Another user's connection is untouched.
func TestSignOutEverywhere(t *testing.T) {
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
			t.Fatal("no policy.revoke for the connection within 5 s of sign out everywhere")
		}
		if pr, ok := v.(*wire.PolicyRevoke); ok {
			if len(pr.PermitIDs) != 1 || pr.PermitIDs[0] != jti {
				t.Fatalf("revoke %+v, want %s", pr, jti)
			}
			break
		}
	}
	if code := sig.CloseCode(deadline - time.Since(start)); code != wire.SignalingSessionEnded {
		t.Fatalf("the other browser's signaling closed with %d, want 4001", code)
	}
	for _, b := range []*cptest.Browser{w.b, elsewhere} {
		if st, _, _ := b.Me(); st != http.StatusUnauthorized {
			t.Fatalf("a session of the user survived: %d", st)
		}
	}
	// Bob's session and socket are untouched.
	if st, _, _ := bob.Me(); st != http.StatusOK {
		t.Fatalf("another user's session ended: %d", st)
	}
	if code := bobSig.CloseCode(200 * time.Millisecond); code != 0 {
		t.Fatalf("another user's signaling closed: %d", code)
	}
}
