// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"net/http"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The dashboard gave the tab its code before the person stopped trusting the browser.
func TestUntrustEndsATabThatIsBeingOpened(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	opening := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	if r := w.alice.Do(http.MethodPost, "/v1/session/untrust", nil); r.Status != http.StatusNoContent {
		t.Fatalf("untrust: %d %s", r.Status, r.Body)
	}
	c := &tabClient{t: t, h: w.h, host: opening.host, key: opening.key, ip: "198.51.100.7", run: opening.run}
	r := c.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, opening, opening.key, opening.origin()), nil)
	if st := c.state(); r.Status == http.StatusOK || st == wire.TabLive {
		t.Fatalf("a code from before Untrust, spent after it: %d, and the tab is %q", r.Status, st)
	}
}

// The exchange has taken its code and waits to write the tab while the Untrust is written.
func TestUntrustEndsATabThatIsBeingWritten(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	opening := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	c := &tabClient{t: t, h: w.h, host: opening.host, key: opening.key, ip: "198.51.100.7", run: opening.run}
	body := exchangeBody(t, opening, opening.key, opening.origin())
	sid := w.alice.Principal().Session.SID
	db := w.h.Core.DB.SQL()
	untrust, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer untrust.Rollback() //nolint:errcheck // a no-op once committed
	busy := db.Stats().InUse
	done := make(chan *cptest.Response, 1)
	go func() { done <- c.do(http.MethodPost, "/__lem/tab/session", body, nil) }()
	eventually(t, "the exchange waiting to write", func() bool { return db.Stats().InUse > busy })
	if _, err := untrust.Exec(`UPDATE sessions SET short = 1, trust_until = NULL, untrusts = untrusts + 1 WHERE sid = ?`, sid); err != nil {
		t.Fatal(err)
	}
	if err := untrust.Commit(); err != nil {
		t.Fatal(err)
	}
	if r := <-done; r.Error() != "not_found" {
		t.Errorf("the exchange: %d %s", r.Status, r.Body)
	}
	if st := c.state(); st == wire.TabLive {
		t.Error("the tab is live")
	}
}
