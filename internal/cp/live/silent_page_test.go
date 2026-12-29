// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A page that says nothing for Idle is gone, a tab's too. What keeps one is a heartbeat, which is all a page
// can send, or a WebSocket ping.
func TestASilentPageIsGone(t *testing.T) {
	parallel(t)
	w := tabWorld(t)
	tab := land(t, w.h, mint(t, w.alice, w.aliceID, w.m.ID, trm, "", ""))
	kept := map[string]*cptest.Socket{"a page that beats": w.alice.Signal(), "a tab that beats": tab.socket(),
		"a page that pings": w.alice.Signal()}
	kept["a page that pings"].Freeze()
	start := time.Now()
	silent := map[string]*cptest.Socket{"page": w.alice.Signal(), "tab": tab.socket()}
	for _, s := range silent {
		s.Freeze()
	}
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(cptest.FastTiming.Idle / 3):
				kept["a page that pings"].Ping()
			}
		}
	}()
	for name, s := range silent {
		if code := s.CloseCode(2 * cptest.FastTiming.Idle); code != wire.SignalingReconnect {
			t.Errorf("a silent %s: close %d", name, code)
		}
	}
	if d := time.Since(start); d < cptest.FastTiming.Idle {
		t.Errorf("the silent were dropped after %v", d)
	}
	for name, s := range kept {
		if code := s.CloseCode(time.Second); code != 0 {
			t.Errorf("%s: close %d", name, code)
		}
	}
}
