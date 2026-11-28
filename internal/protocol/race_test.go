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

package protocol

import (
	"crypto/sha256"
	"sync"
	"testing"
	"time"
)

// TestRaceStress drives every verifier and lease entry point at once, with
// timers firing, sessions replaced and policy changing (review 1, T8). It
// asserts nothing beyond termination; its value is under -race, which
// scripts/go-test.sh runs for this package.
func TestRaceStress(t *testing.T) {
	f := loadPermits(t)
	fpB := sha256.Sum256(testBrowserCert)
	for round := 0; round < 20; round++ {
		h := newTestHost(t, f)
		var wg sync.WaitGroup
		leases := make(chan *ConnectionLease, 256)
		for _, c := range f.Connection {
			if !c.OK {
				continue
			}
			c := c
			wg.Add(1)
			go func() {
				defer wg.Done()
				if l, err := h.v.VerifyConnection([]byte(c.Token),
					ConnBinding{CID: c.CID, Transport: Transport(c.Transport)}); err == nil {
					leases <- l
				}
			}()
		}
		stop := make(chan struct{})
		var bg sync.WaitGroup
		for _, fn := range []func(){
			func() { h.v.PolicyChanged() },
			func() { h.clock.Advance(3 * time.Second) },
			func() { h.v.mu.Lock(); s := *h.v.session; h.v.mu.Unlock(); h.v.SetSession(s) },
			func() { h.v.CPNow() },
			func() { h.policy.revoke(0, "nothing") },
		} {
			fn := fn
			bg.Add(1)
			go func() {
				defer bg.Done()
				for {
					select {
					case <-stop:
						return
					default:
						fn()
					}
				}
			}()
		}
		wg.Wait()
		close(leases)
		for l := range leases {
			var lw sync.WaitGroup
			for _, fn := range []func(){
				func() { l.Grant() },
				func() { _ = l.AcceptAnswer(answerSDP(fpB)) },
				func() { _ = l.CheckPeerCertificate(testBrowserCert) },
				func() { l.Extend() },
				func() { h.v.ExtendLease(l.cid) },
				func() { l.Close() },
			} {
				fn := fn
				lw.Add(1)
				go func() { defer lw.Done(); fn() }()
			}
			lw.Wait()
		}
		close(stop)
		bg.Wait()
	}
}
