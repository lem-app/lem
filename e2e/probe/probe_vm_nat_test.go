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

import (
	"os"
	"testing"
	"time"
)

// Machine c is a VM behind NAT that the browser cannot reach (e2e/README.md,
// "Machine c"): the protocol level of the first field report of v0.1.0. On
// 'auto' the machine gets STUN only (ADR-0006 §3.6, live/browser.go
// hostICE), so the one relayed path is the browser's relay to the machine's
// server-reflexive address: it works while the machine's UDP reaches the
// relay, and cannot while it does not (TCP out only). relay only works in
// both; the dashboard falls back to it (web/dashboard connection.ts, 11).
// This file sorts after probe_test.go: its connections come after the
// relay quota measurements.
func TestBehindNAT(t *testing.T) {
	if os.Getenv("LEM_E2E_BUNDLE") != "" {
		t.Skip("the bundle's world has no machine c")
	}
	setup(t)
	sig := aliceFor(t).Signal()
	m := world.machines["c"]
	type outcome struct {
		err  error
		path string
		took time.Duration
	}
	try := func(t *testing.T, udp, transport string) outcome {
		// A name per subtest: the first one's terminal, stopped, still holds its own.
		id := tempTerminal(t, sig, m, "nat-"+udp+"-"+transport)
		start := time.Now()
		c, err := sig.Connect(m, id, ConnOpts{Transport: transport})
		o := outcome{err: err, took: time.Since(start).Round(100 * time.Millisecond)}
		if err != nil {
			return o
		}
		defer c.Close()
		o.path, _ = c.Path()
		term, err := c.OpenTerminal(id, 80, 24)
		if err != nil {
			o.err = err
			return o
		}
		echo(t, term, "nat-"+transport)
		return o
	}
	for _, udp := range []string{"open", "blocked"} {
		t.Run("udp-"+udp, func(t *testing.T) {
			if udp == "blocked" {
				top.Ask(t, "udp-block c", time.Minute)
				t.Cleanup(func() { top.Ask(t, "udp-open c", time.Minute) })
			}
			auto := try(t, udp, "auto")
			t.Logf("MEASURE nat: machine c's UDP %s: auto %v over %q after %s", udp, auto.err, auto.path, auto.took)
			relay := try(t, udp, "relay")
			t.Logf("MEASURE nat: machine c's UDP %s: relay only %v over %q after %s", udp, relay.err, relay.path, relay.took)
			if relay.err != nil || relay.path != "relay" {
				t.Fatalf("relay only to machine c: %v over %q", relay.err, relay.path)
			}
			switch {
			case udp == "open" && (auto.err != nil || auto.path != "relay"):
				// ADR-0006 §3.6: the browser's relay reaches a machine behind
				// NAT whose UDP reaches the relay.
				t.Fatalf("auto to machine c behind NAT: %v over %q", auto.err, auto.path)
			case udp == "blocked" && auto.err == nil:
				// The machine has no relay of its own on auto: nothing can
				// reach it. If this connects, the design changed; update
				// ADR-0006 §3.6 and the dashboard's fallback.
				t.Fatalf("auto to machine c with its UDP blocked connected over %q", auto.path)
			}
		})
	}
}
