// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"bytes"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/cp/relay"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func relayUsername(ice []wire.ICEServer) string {
	for _, s := range ice {
		if s.Username != "" {
			return s.Username
		}
	}
	return ""
}

// A dozen panes after a laptop wake, each through six ICE restart rounds: 84 credentials handed
// out, which used to be 84 of the 90 mints the user has in ten minutes.
func TestADozenPanesAndTheirRestartsMintOnce(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withTURN, noLeaseRounds)
	sig := w.alice.Signal()
	var cids []string
	names := map[string]bool{}
	for i := 0; i < 12; i++ {
		cr, _ := w.opened(sig, w.alice.Connections(w.m.ID, trm, "auto"), true)
		cids = append(cids, cr.CID)
		names[relayUsername(cr.ICEServers)] = true
	}
	for round := 0; round < live.RestartsPerConn; round++ {
		for _, cid := range cids {
			askRestart(sig, cid)
			rs, _ := w.restarted(sig, cid)
			names[relayUsername(rs.ICEServers)] = true
			w.answers(sig, cid)
			w.ctl.Send(&wire.ConnectionEstablished{Envelope: cptest.Env(), CID: cid})
			cptest.Expect[wire.ConnectionEstablished](t, sig, wait)
			w.h.Core.Hub.RestartedAgo(cid, live.RestartEvery+time.Second)
		}
	}
	if n := w.h.Core.Hub.MintsOf(w.aliceID, turn.Own); n != 1 || len(names) != 1 || names[""] {
		t.Fatalf("84 hand-outs took %d mints (credentials %v), want 1 of the ceiling's %d", n, names, turn.MintsPerUser)
	}
}

// When no new credential may be made, a restart is refused and the reconnect that follows says how
// long until one may: the page waits that out instead of spending its reconnects.
func TestARefusedMintSaysHowLongToWait(t *testing.T) {
	parallel(t)
	w := restartSetup(t, withTURN, noLeaseRounds)
	sig := w.alice.Signal()
	cid, _ := w.own(sig, "auto")
	w.h.Core.Hub.SpendMints(t, w.aliceID, turn.Own, turn.MintsPerUser-1)
	// Half of the 10-minute credential is used up: it is no longer handed out, and no new one may be made.
	w.h.Clock.Advance(6 * time.Minute)
	askRestart(sig, cid)
	w.refusedRestart(sig, cid, "a restart with the mint limit reached")
	r := connReq(w.alice, w.aliceID, w.m.ID, trm, "", cid)
	if r.Status != http.StatusTooManyRequests || r.Error() != "rate_limited" || bytes.Contains(r.Body, []byte("turn:")) {
		t.Fatalf("reconnect at the mint limit: %d %s", r.Status, r.Body)
	}
	after, err := strconv.Atoi(r.Header.Get("Retry-After"))
	// The first mint, six minutes ago, leaves the window in four.
	if err != nil || after < 239 || after > 241 {
		t.Fatalf("Retry-After %q, want 240", r.Header.Get("Retry-After"))
	}
	w.h.Clock.Advance(time.Duration(after) * time.Second)
	if cr := w.alice.Connections(w.m.ID, trm, "auto"); cr.Status != http.StatusCreated {
		t.Fatalf("after the wait: %d %s", cr.Status, cr.Body)
	}
}

// Reuse sits behind every decision a hand-out passed before: a user over the allowance, or signed
// out, gets no relay credential however recent the last one is.
func TestAStillValidCredentialIsNotHandedOutPastTheDecisions(t *testing.T) {
	parallel(t)
	t.Run("over the allowance", func(t *testing.T) {
		w := setup(t, withAllowance)
		meter := &alive{t: t, h: w.h}
		meter.tick(relay.Interval)
		first := w.b.Connections(w.m.ID, trm, "auto")
		cr := cptest.Body[wire.ConnectionCreateResponse](t, first, "connection.create.response")
		if relayUsername(cr.ICEServers) == "" {
			t.Fatalf("under the allowance: %+v", cr.ICEServers)
		}
		meter.tick(relay.Interval, relay.Use{Handle: handleFor(w), Bytes: allowance})
		again := w.b.Connections(w.m.ID, trm, "auto")
		cr = cptest.Body[wire.ConnectionCreateResponse](t, again, "connection.create.response")
		if n, creds := turnEntries(cr.ICEServers); n != 0 || creds || cr.Relay != "exhausted" {
			t.Fatalf("over the allowance: %+v %q", cr.ICEServers, cr.Relay)
		}
	})
	t.Run("signed out", func(t *testing.T) {
		w := setup(t, withTURN)
		if r := w.b.Connections(w.m.ID, trm, "auto"); r.Status != http.StatusCreated {
			t.Fatalf("signed in: %d", r.Status)
		}
		if r := w.b.Do(http.MethodPost, "/auth/logout-all", nil); r.Status != http.StatusNoContent {
			t.Fatalf("logout-all: %d", r.Status)
		}
		_, _, id := w.h.NewBrowser().Me()
		r := w.b.ConnectionsFor(id, w.m.ID, trm, "auto")
		if r.Status != http.StatusUnauthorized || bytes.Contains(r.Body, []byte("turn:")) {
			t.Fatalf("signed out: %d %s", r.Status, r.Body)
		}
	})
}
