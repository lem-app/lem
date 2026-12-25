// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func answerTrust(t *testing.T, b *cptest.Browser, answer string) {
	t.Helper()
	if r := b.Do(http.MethodPost, "/v1/session/"+answer, nil); r.Status != http.StatusNoContent {
		t.Fatalf("%s: %d %s", answer, r.Status, r.Body)
	}
}

func opensNothing(t *testing.T, what string, c *tabClient) {
	t.Helper()
	if st := c.state(); st != wire.TabSignedOut {
		t.Errorf("%s: the tab's address is %q", what, st)
	}
	if r := c.connectReq("auto"); r.Error() != "not_found" {
		t.Errorf("%s: a connection: %d", what, r.Status)
	}
	if code := c.socket().CloseCode(wait); code != wire.SignalingSessionEnded {
		t.Errorf("%s: the tab socket: close %d", what, code)
	}
}

// The sign-in's cookie went with the browser, the key in the tab origin's storage did not. The next
// person opens the tab's address from the history.
func TestTabOfAnUntrustedBrowserAfterItCloses(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	answerTrust(t, w.alice, "untrust")
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	if st := c.state(); st != wire.TabLive {
		t.Fatalf("while the browser is open: %q", st)
	}
	tabConnect(t, w, c, c.socket())

	delete(w.alice.Jar, auth.SessionCookie)
	c.browserCloses()
	w.h.Clock.Advance(time.Hour)
	opensNothing(t, "in the next run", c)
	c.run = ""
	opensNothing(t, "without a run", c)
}

// Signing in again after the browser closed, and out, cannot reach the sign-in before.
func TestTabOfTheSignInBeforeTheBrowserClosed(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	answerTrust(t, w.alice, "untrust")
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	delete(w.alice.Jar, auth.SessionCookie)
	c.browserCloses()
	w.alice.Login("idp", cptest.Alice.Subject)
	if r := w.alice.Do(http.MethodPost, "/auth/logout", nil); r.Status != http.StatusNoContent {
		t.Fatalf("sign out: %d", r.Status)
	}
	opensNothing(t, "after the sign-out", c)
}

func TestTabOfAnUntrustedBrowserNeedsARun(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	answerTrust(t, w.alice, "untrust")
	op := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	op.run = ""
	c := &tabClient{t: t, h: w.h, host: op.host, key: op.key, ip: "198.51.100.7"}
	if r := c.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()), nil); r.Error() != "not_found" {
		t.Errorf("an open without a run: %d %s", r.Status, r.Body)
	}
	if got := refusals(t, w); len(got) != 1 || got[0] != "no_run" {
		t.Errorf("recorded %v", got)
	}
}

// A control plane of the version before keeps no run with the tabs it opens.
func TestTabOfTheVersionBeforeInAnUntrustedBrowser(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	answerTrust(t, w.alice, "untrust")
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	if _, err := w.h.Core.DB.SQL().Exec(`UPDATE tab_sessions SET run_hash = NULL`); err != nil {
		t.Fatal(err)
	}
	opensNothing(t, "with a run", c)
	c.run = ""
	opensNothing(t, "without a run", c)
}

// Another open of the resource in the next run: its run is the one that counts from then on.
func TestTabOpenedAgainInTheNextRun(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	answerTrust(t, w.alice, "untrust")
	before := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	after := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	if st := after.state(); st != wire.TabLive {
		t.Errorf("the tab opened again: %q", st)
	}
	after.run = before.run
	opensNothing(t, "with the run before", after)
}

func TestTabOfATrustedBrowserOutlivesARun(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	long := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	op := mint(t, w.alice, w.aliceID, w.m.ID, trm2, "", "")
	op.run = ""
	silent := land(t, w.h, op)
	long.browserCloses()
	for what, c := range map[string]*tabClient{"in the next run": long, "opened without a run": silent} {
		if st := c.state(); st != wire.TabLive {
			t.Errorf("%s: %q", what, st)
		}
		if r := c.connectReq("auto"); r.Status != http.StatusCreated {
			t.Errorf("%s: a connection: %d %s", what, r.Status, r.Body)
		}
	}

	own := w.h.NewBrowser()
	own.Login("idp", cptest.Alice.Subject)
	answerTrust(t, own, "untrust")
	own.StepUp(cptest.Alice.Subject)
	c := land(t, w.h, mint(t, own, w.aliceID, w.m.ID, trm, "", ""))
	answerTrust(t, own, "trust")
	c.browserCloses()
	if st := c.state(); st != wire.TabLive {
		t.Errorf("trusted since it was opened, in the next run: %q", st)
	}
}

// Every request that needs the key needs the run, Stop sharing from the owner's tab included.
func TestStopSharingFromATabNeedsTheRun(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	sh := w.give(w.bob, trm, "terminal.viewer")
	answerTrust(t, w.alice, "untrust")
	c := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	revoke := func() *cptest.Response {
		n := c.nonce()
		return c.do(http.MethodPost, "/__lem/tab/shares/"+sh.ID+"/revoke", c.withRun(map[string]string{"nonce": n,
			"jkt": c.key.jkt, "sig": c.key.sign(t, signed("revoke", c.origin(), n, sh.ID))}), nil)
	}
	run := c.run
	c.browserCloses()
	if r := revoke(); r.Error() != "not_found" {
		t.Errorf("in the next run: %d %s", r.Status, r.Body)
	}
	c.run = run
	if r := revoke(); r.Status != http.StatusNoContent {
		t.Errorf("in its own run: %d %s", r.Status, r.Body)
	}
}

// Said again it changes nothing of the session, and still ends what was being opened.
func TestASecondUntrustEndsATabThatIsBeingOpened(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	answerTrust(t, w.alice, "untrust")
	op := mint(t, w.alice, w.aliceID, w.m.ID, trm, "", "")
	answerTrust(t, w.alice, "untrust")
	c := &tabClient{t: t, h: w.h, host: op.host, key: op.key, ip: "198.51.100.7", run: op.run}
	if r := c.do(http.MethodPost, "/__lem/tab/session", exchangeBody(t, op, op.key, op.origin()), nil); r.Error() != "not_found" {
		t.Errorf("the exchange: %d %s", r.Status, r.Body)
	}
	if evs, err := w.h.Core.DB.AuditEvents(t.Context(), audit.SessionUntrusted); err != nil || len(evs) != 1 {
		t.Errorf("%d rows of Untrust %v", len(evs), err)
	}
}
