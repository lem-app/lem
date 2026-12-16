// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"testing"
)

// lagTerm is a terminal with no program and no screen, and its subscribers, for what offer
// does with what each has waiting.
func lagTerm(lim Limits, views ...bool) (*term, []*sub) {
	t := &term{srv: &Server{lim: lim.withDefaults()}, subs: map[*sub]struct{}{}}
	var subs []*sub
	for _, v := range views {
		s := &sub{t: t, view: v, synced: true, wake: make(chan struct{}, 1)}
		t.subs[s] = struct{}{}
		subs = append(subs, s)
	}
	return t, subs
}

// No subscriber, a guest's no more than the owner's, has more than its lag of output waiting,
// however much the program writes and however little it takes: past the lag it falls behind,
// what waited is freed, and the terminal's and the machine's counts come back to nothing.
func TestOutputWaitingIsBoundedByTheLag(t *testing.T) {
	const lag = 16 << 10
	tm, subs := lagTerm(Limits{Lag: lag, SubQueue: 1 << 20, TerminalQueue: 4 << 20, MachineQueue: 8 << 20}, false, true, true)
	f := frame(msgOutput, bytes.Repeat([]byte("y\r\n"), 1000))
	behind := 0
	tm.mu.Lock()
	defer tm.mu.Unlock()
	for i := 0; i < 200; i++ {
		for _, s := range subs {
			if s.stale {
				// Given its snapshot, at once: it is in step again, and nothing was taken.
				s.stale = false
				behind++
			}
			tm.offer(s, f, false)
			if s.queued > lag {
				t.Fatalf("a subscriber (view %v) has %d bytes waiting, its lag is %d", s.view, s.queued, lag)
			}
		}
		if tm.queued > int64(len(subs))*lag {
			t.Fatalf("%d bytes wait for the terminal's %d subscribers, at most %d", tm.queued, len(subs), len(subs)*lag)
		}
	}
	if behind < len(subs) {
		t.Fatalf("subscribers fell behind %d times: the test shows nothing", behind)
	}
	for _, s := range subs {
		s.fallBehind()
	}
	if tm.queued != 0 || tm.viewQueued != 0 || tm.srv.used.Load() != 0 {
		t.Errorf("after every subscriber fell behind: the terminal counts %d (viewers %d), the machine %d", tm.queued, tm.viewQueued, tm.srv.used.Load())
	}
}

// A copy is never what makes a typist fall behind: one that is not behind is told of every
// copy, though its lag is all but full, and only output past the lag makes it fall behind.
func TestACopyNeverMakesATypistFallBehind(t *testing.T) {
	const lag = 4 << 10
	tm, subs := lagTerm(Limits{Lag: lag}, false)
	s := subs[0]
	tm.mu.Lock()
	defer tm.mu.Unlock()
	out := frame(msgOutput, bytes.Repeat([]byte("x"), lag-64))
	tm.offer(s, out, false)
	tm.offer(s, frame(msgCopy, bytes.Repeat([]byte("c"), 200)), true)
	if s.stale || len(s.q) != 2 {
		t.Fatalf("a typist within its lag lost a copy: behind %v, %d frames waiting", s.stale, len(s.q))
	}
	tm.offer(s, frame(msgOutput, []byte("more")), false)
	if !s.stale {
		t.Errorf("output past the lag did not make the typist fall behind: %d bytes waiting, lag %d", s.queued, lag)
	}
}
