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

func TestSignOutEverywhere(t *testing.T) {
	parallel(t)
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
	if st, _, _ := bob.Me(); st != http.StatusOK {
		t.Fatalf("another user's session ended: %d", st)
	}
	if code := bobSig.CloseCode(200 * time.Millisecond); code != 0 {
		t.Fatalf("another user's signaling closed: %d", code)
	}
}

// The asking browser's own signaling and connection go on, and the others' end.
func TestSignOutOthers(t *testing.T) {
	parallel(t)
	w := setup(t)
	sig := w.b.Signal()
	jti := jti(t, establish(t, w, sig).Permit)

	asks := w.h.NewBrowser() // Alice, in another browser
	asks.Login("idp", cptest.Alice.Subject)
	asksSig := asks.Signal()
	if r := asks.Do(http.MethodPost, "/auth/logout-others", nil); r.Status != http.StatusNoContent {
		t.Fatalf("logout-others: %d %s", r.Status, r.Body)
	}
	if pr := cptest.Expect[wire.PolicyRevoke](t, w.ctl, wait); len(pr.PermitIDs) != 1 || pr.PermitIDs[0] != jti {
		t.Fatalf("revoke %+v, want %s", pr, jti)
	}
	if code := sig.CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Fatalf("the other browser's signaling closed with %d, want 4001", code)
	}
	if code := asksSig.CloseCode(200 * time.Millisecond); code != 0 {
		t.Fatalf("the asking browser's signaling closed: %d", code)
	}
	if st, _, _ := asks.Me(); st != http.StatusOK {
		t.Fatalf("the asking browser was signed out: %d", st)
	}
}

func TestAPageThatDoesNotReadHoldsUpNoSignOut(t *testing.T) {
	parallel(t)
	w := setup(t, noLeaseRounds)
	w.b.Signal()
	w.h.Core.Hub.HoldFullPages(t)
	reads := w.b.Signal()
	answer := make(chan *cptest.Response, 1)
	go func() { answer <- w.b.Do(http.MethodPost, "/auth/logout", nil) }()
	if code := reads.CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Errorf("the page that reads closed with %d, want %d", code, wire.SignalingSessionEnded)
	}
	select {
	case r := <-answer:
		if r.Status != http.StatusNoContent {
			t.Errorf("logout: %d %s", r.Status, r.Body)
		}
	case <-time.After(wait):
		t.Error("the sign-out waits for the page that does not read")
	}
}
