// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A restart forgets the counts.
package ratelimit

import (
	"sync"
	"time"
)

type Window struct {
	Limit int
	Per   time.Duration

	mu        sync.Mutex
	events    map[string][]time.Time
	lastSweep time.Time
	sweeps    int
}

func New(limit int, per time.Duration) *Window {
	return &Window{Limit: limit, Per: per, events: map[string][]time.Time{}}
}

const sweepAt = 10000

// The walk holds the mutex for every key, so a table full of live keys must not
// make every call pay for it.
const SweepEvery = time.Minute

// The caller holds w.mu.
func (w *Window) sweep(now time.Time) {
	if !w.lastSweep.IsZero() && now.Sub(w.lastSweep) < SweepEvery && !now.Before(w.lastSweep) {
		return
	}
	w.lastSweep = now
	w.sweeps++
	for k := range w.events {
		w.live(k, now)
	}
}

// Sweep drops the keys whose events have all expired.
func (w *Window) Sweep(now time.Time) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.sweep(now)
}

func (w *Window) live(key string, now time.Time) []time.Time {
	ev := w.events[key]
	cut := 0
	for cut < len(ev) && !ev[cut].After(now.Add(-w.Per)) {
		cut++
	}
	if cut > 0 {
		ev = append(ev[:0:0], ev[cut:]...)
		if len(ev) == 0 {
			delete(w.events, key)
		} else {
			w.events[key] = ev
		}
	}
	return ev
}

func (w *Window) Count(key string, now time.Time) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.live(key, now))
}

func (w *Window) Exceeded(key string, now time.Time) bool { return w.Count(key, now) >= w.Limit }

func (w *Window) Add(key string, now time.Time) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	ev := append(w.live(key, now), now)
	w.events[key] = ev
	if len(w.events) > sweepAt {
		w.sweep(now)
	}
	return len(ev)
}

// Tests assert that no address is among them.
func (w *Window) Keys(now time.Time) []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	var out []string
	for k := range w.events {
		if len(w.live(k, now)) > 0 {
			out = append(out, k)
		}
	}
	return out
}

// Nothing live is evicted to make room, so a caller cannot reset its own count
// by filling the table with other keys.
func (w *Window) AllowBounded(key string, now time.Time, maxKeys int) (ok, full bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	ev := w.live(key, now)
	if len(ev) == 0 && len(w.events) >= maxKeys {
		w.sweep(now)
		if len(w.events) >= maxKeys {
			return false, true
		}
	}
	if len(ev) >= w.Limit {
		return false, false
	}
	w.events[key] = append(ev, now)
	return true, false
}

// GiveBack forgets the last event of key.
func (w *Window) GiveBack(key string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	switch ev := w.events[key]; len(ev) {
	case 0:
	case 1:
		delete(w.events, key)
	default:
		w.events[key] = ev[:len(ev)-1]
	}
}

func (w *Window) Retain(keep func(key string) bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for k := range w.events {
		if !keep(k) {
			delete(w.events, k)
		}
	}
}

func (w *Window) Allow(key string, now time.Time) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	ev := w.live(key, now)
	if len(ev) >= w.Limit {
		return false
	}
	w.events[key] = append(ev, now)
	return true
}

// FreeIn is how long until Allow could pass for key: 0 when it could now.
func (w *Window) FreeIn(key string, now time.Time) time.Duration {
	w.mu.Lock()
	defer w.mu.Unlock()
	ev := w.live(key, now)
	if len(ev) < w.Limit {
		return 0
	}
	return ev[len(ev)-w.Limit].Add(w.Per).Sub(now)
}
