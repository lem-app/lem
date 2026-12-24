// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package link

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func claimOf(h *Handlers, rid, user string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/v1/links/"+rid+"/claim", strings.NewReader(`{"tenant_id":"t_1","alias":"box"}`))
	r.Header.Set("Content-Type", "application/json")
	r.SetPathValue("rid", rid)
	w := httptest.NewRecorder()
	h.Claim(w, r, auth.Principal{User: store.User{ID: user}})
	return w
}

// The database write of one rid's claim or start must not hold up another rid's: anyone signed
// in, or anyone at all for a start, could otherwise stall every machine being added.
func TestASlowWriteHoldsUpNoOtherRid(t *testing.T) {
	yes := func(auth.Principal) bool { return true }
	h := New(time.Now, false, yes, yes)
	entered, release := make(chan struct{}), make(chan struct{})
	h.SetClaimer(func(_ *http.Request, enrollment string, _ auth.Principal, _ *wire.LinkClaimRequest) (*wire.LinkClaimResponse, error) {
		if enrollment == "enr_slow" {
			close(entered)
			<-release
		}
		return &wire.LinkClaimResponse{MachineID: "m_" + enrollment, KeyVersion: 1, Alias: "box"}, nil
	})
	hello := wire.LinkHelloResponse{Kind: "machine"}
	for _, rid := range []string{"slow", "other"} {
		if _, err := h.StartMachine(rid, true, hello, func(time.Time) (string, error) { return "enr_" + rid, nil }); err != nil {
			t.Fatal(err)
		}
	}
	slow := make(chan int, 1)
	go func() { slow <- claimOf(h, "slow", "u_1").Code }()
	<-entered

	done := make(chan error, 1)
	go func() {
		if w := claimOf(h, "other", "u_2"); w.Code != http.StatusOK {
			done <- fmt.Errorf("claim of another rid: %d %s", w.Code, w.Body)
			return
		}
		// A start whose own write is slow is the same case: this one must not wait either.
		_, err := h.StartMachine("third", true, hello, func(time.Time) (string, error) { return "enr_third", nil })
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("another rid waited for one rid's database write")
	}
	// The same rid meanwhile is told it is taken, not queued behind the write.
	if w := claimOf(h, "slow", "u_1"); w.Code != http.StatusConflict {
		t.Fatalf("the same rid during its write: %d", w.Code)
	}
	close(release)
	if code := <-slow; code != http.StatusOK {
		t.Fatalf("the slow claim: %d", code)
	}
}
