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

//go:build e2e

package probe

// The relay allowance end to end (ADR-0006 Appendix C, R-8): the real
// meter beside the pinned coturn, reading its log, reporting through the
// edge, ending sessions over coturn's CLI. These run in scripts/e2e.sh's
// allowance lane, whose control plane sets a 50 MB allowance
// (e2e/config/control-allowance.json); elsewhere (20 GB) they skip. The
// lane runs only these, in this order: the second needs alice over.

import (
	"bytes"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/relay"
	cpturn "github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const laneAllowance = 50_000_000

// relayUsage is the user's own pool's usage line (their own machines).
func relayUsage(t *testing.T, b *Browser) wire.RelayPoolUsage {
	t.Helper()
	var u wire.RelayUsageResponse
	if st, code := b.API(http.MethodGet, "/v1/relay/usage", nil, "relay.usage.response", &u); st != http.StatusOK {
		t.Fatalf("GET /v1/relay/usage: %d %s", st, code)
	}
	if u.Own == nil {
		t.Fatal("GET /v1/relay/usage: no own pool")
	}
	return *u.Own
}

func needAllowanceLane(t *testing.T) {
	t.Helper()
	setup(t)
	var u wire.RelayUsageResponse
	st, code := aliceFor(t).API(http.MethodGet, "/v1/relay/usage", nil, "relay.usage.response", &u)
	if st == http.StatusNotFound {
		t.Skip("the allowance lane's test (no allowance here)")
	}
	if st != http.StatusOK {
		t.Fatalf("GET /v1/relay/usage: %d %s", st, code)
	}
	if u.Own == nil || u.Own.Allowance != laneAllowance {
		t.Skipf("the allowance lane's test (allowance %+v here, %d there)", u.Own, laneAllowance)
	}
}

// relayNote creates a connection for transport and returns its TURN URL
// count, its relay note and the refusal code.
func relayNote(t *testing.T, b *Browser, machine, resource, transport string) (int, string, string) {
	t.Helper()
	_, der, _ := newCert()
	st, code, cr := b.CreateConnection(machine, resource, transport, protocol.CertificateFingerprint(der))
	if st != http.StatusCreated {
		return 0, "", code
	}
	n := 0
	for _, s := range cr.ICEServers {
		for _, u := range s.URLs {
			if strings.HasPrefix(u, "turn:") || strings.HasPrefix(u, "turns:") {
				n++
			}
		}
	}
	return n, cr.Relay, ""
}

// SECURE (Appendix C.6, C.7; the 50 MB lane): a relayed download that
// takes its user over the allowance is cut within 15 s of the CP counting
// it, by the meter's cs over coturn's CLI; from then on the user gets no
// relay (an auto connection says "exhausted" and opens direct; relay only
// is refused relay_exhausted), and a session the user's credential opens
// anyway is ended on sight. nginx passes the report path only from the
// TURN address.
func TestRelayAllowanceCut(t *testing.T) {
	needAllowanceLane(t)
	b := aliceFor(t)
	sig := b.Signal()
	m := world.machines["a"]
	app := publish(t, sig, m)
	if u := relayUsage(t, b); u.Used >= laneAllowance {
		t.Fatalf("precondition: alice used %d of %d already", u.Used, laneAllowance)
	}

	// SECURE: the report path is the TURN host's only; the edge refuses
	// the probe's address before the CP sees a byte.
	st, body := b.Raw(http.MethodPost, top.CP+"/v1/relay/report", []byte(`{}`), http.Header{"Content-Type": {"application/json"}})
	if st.StatusCode != http.StatusForbidden || bytes.Contains(body, []byte(`"code"`)) {
		t.Fatalf("SECURE: the report path from the probe's address: %d %s, want nginx's 403", st.StatusCode, body)
	}

	c, err := sig.Connect(m, app, ConnOpts{Transport: "relay", RelayOnly: true})
	if err != nil {
		t.Fatalf("a relay-only connection under the allowance: %v", err)
	}
	defer c.Close()
	if p, _ := c.Path(); p != "relay" {
		t.Fatalf("path %q", p)
	}
	// 60 MiB down, relayed at both ends: about 4 bytes counted per byte
	// moved, so the allowance falls after about 12 MB, in about 25 s.
	// moved counts the download's bytes as they arrive: a session coturn
	// ends stops them at once, while the probe's ICE takes another 25-30 s
	// to call the connection failed.
	var moved atomic.Int64
	go func() {
		r, err := c.HTTP(app, "GET", "/download?mb=60&seed=7", nil, nil, 0)
		if err != nil {
			return
		}
		buf := make([]byte, 64<<10)
		for {
			n, err := r.Body.Read(buf)
			moved.Add(int64(n))
			if err != nil {
				return
			}
		}
	}()
	var over time.Time
	Eventually(t, 4*time.Minute, "alice's usage to reach the allowance", func() bool {
		if relayUsage(t, b).Used >= laneAllowance {
			over = time.Now()
			return true
		}
		return false
	})
	// SECURE: within 15 s of the CP counting her over, nothing more moves.
	var stalled time.Time
	last, lastAt := moved.Load(), time.Now()
	for time.Since(over) < 30*time.Second {
		time.Sleep(500 * time.Millisecond)
		if n := moved.Load(); n != last {
			last, lastAt = n, time.Now()
		} else if time.Since(lastAt) >= 5*time.Second {
			stalled = lastAt
			break
		}
	}
	if stalled.IsZero() {
		t.Fatalf("SECURE: 30 s after alice went over, her relayed download still moved (%d bytes)", moved.Load())
	}
	t.Logf("MEASURE H9: the relayed download's last byte arrived %s after the CP showed alice over (%d of %d bytes)",
		stalled.Sub(over).Round(100*time.Millisecond), moved.Load(), 60<<20)
	if d := stalled.Sub(over); d > 15*time.Second {
		t.Fatalf("SECURE: alice's relayed download moved for %s after the CP counted her over, over 15 s", d.Round(time.Second))
	}
	if moved.Load() >= 60<<20 {
		t.Fatal("SECURE: the whole download crossed the relay after the allowance was used up")
	}
	if l := top.Log("coturn.log"); !strings.Contains(l, "Session to be forcefully canceled") {
		t.Fatal("SECURE: coturn logged no cs (the meter did not end the session)")
	}
	select {
	case <-c.Dead():
	case <-time.After(time.Minute):
		t.Fatal("the relayed connection was not seen to fail within a minute of its relay ending")
	}

	// From now on: no relay for alice; direct still opens.
	n, note, code := relayNote(t, b, m, app, "auto")
	if code != "" || n != 0 || note != "exhausted" {
		t.Fatalf("SECURE: over the allowance an auto connection: %d TURN urls, relay %q, refusal %q", n, note, code)
	}
	if _, _, code := relayNote(t, b, m, app, "relay"); code != "relay_exhausted" {
		t.Fatalf("SECURE: over the allowance a relay-only connection: %q, want relay_exhausted", code)
	}
	direct := connect(t, sig, m, app, "auto")
	if r, body, err := direct.Get(app, "/", nil); err != nil || r.Status != 200 || !bytes.Contains(body, []byte("lem e2e testapp")) {
		t.Fatalf("the direct connection over the allowance: %v %+v", err, r)
	}
	direct.Close()

	// A credential of alice's minted while she was under, used now: coturn
	// still grants it (its expiry is checked once), and the meter ends the
	// session on sight.
	cred := selfMinted(t, "turn.test:3478", cpturn.Handle(os.Getenv("LEM_E2E_TURN_SECRET"), world.aliceID), time.Minute)
	a, err := allocate(cred)
	if err != nil {
		t.Fatalf("an allocation with a fresh credential: %v", err)
	}
	defer a.Release()
	Eventually(t, 15*time.Second, "the meter to end the over user's new session", func() bool {
		for _, l := range strings.Split(top.Log("coturn.log"), "\n") {
			if strings.Contains(l, "closed (2nd stage), user <"+cred.User+">") {
				return true
			}
		}
		return false
	})
}

// SECURE (Appendix C.7): the meter stopped, the CP fails closed once no
// report has come for StaleAfter: every connection is direct only, saying
// "unavailable", relay only is refused; the meter back, the CP opens again
// within an interval or two. (Alice is over by now: open, she is
// "exhausted", which shows the CP is reading reports.) A few connection
// requests at fixed times, not a poll: the CP caps them per resource.
func TestRelayAllowanceMeterDown(t *testing.T) {
	needAllowanceLane(t)
	b := aliceFor(t)
	sig := b.Signal()
	m := world.machines["a"]
	trm := tempTerminal(t, sig, m, "meter-down")
	note := func() (string, string) {
		_, n, code := relayNote(t, b, m, trm, "auto")
		return n, code
	}
	if n, code := note(); n != "exhausted" {
		t.Fatalf("precondition: alice's relay %q (%s), want exhausted", n, code)
	}
	top.Ask(t, "stop meter", 2*time.Minute)
	stopped := time.Now()
	time.Sleep(relay.StaleAfter - 3*relay.Interval)
	if n, code := note(); n != "exhausted" {
		t.Fatalf("%s after the meter stopped, before StaleAfter: relay %q (%s), want exhausted", time.Since(stopped).Round(time.Second), n, code)
	}
	time.Sleep(time.Until(stopped.Add(relay.StaleAfter + 2*relay.Interval)))
	if n, code := note(); n != "unavailable" {
		t.Fatalf("SECURE: %s after the meter stopped: relay %q (%s), want unavailable (fail closed)", time.Since(stopped).Round(time.Second), n, code)
	}
	if _, _, code := relayNote(t, b, m, trm, "relay"); code != "unavailable" {
		t.Fatalf("SECURE: the meter down, relay only: %q, want unavailable", code)
	}
	top.Ask(t, "start meter", 2*time.Minute)
	started := time.Now()
	time.Sleep(3 * relay.Interval)
	if n, code := note(); n != "exhausted" {
		t.Fatalf("%s after the meter started: relay %q (%s), want exhausted (open again)", time.Since(started).Round(time.Second), n, code)
	}
}
