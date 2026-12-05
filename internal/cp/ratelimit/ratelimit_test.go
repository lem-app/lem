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

package ratelimit

import (
	"fmt"
	"testing"
	"time"
)

var t0 = time.Unix(1_800_000_000, 0).UTC()

// SECURE: a table held full of live keys does not make every refused call
// walk it under the mutex: AllowBounded sweeps at most once per
// SweepEvery, and a key that ages out is dropped by the next sweep.
func TestSweepAtMostOncePerInterval(t *testing.T) {
	const max = 100
	w := New(1, time.Hour)
	for i := 0; i < max; i++ {
		if ok, full := w.AllowBounded(fmt.Sprintf("k%d", i), t0, max); !ok || full {
			t.Fatalf("filling %d: %v %v", i, ok, full)
		}
	}
	for i := 0; i < 1000; i++ {
		if ok, full := w.AllowBounded(fmt.Sprintf("new%d", i), t0.Add(time.Duration(i)*time.Millisecond), max); ok || !full {
			t.Fatalf("new key %d with the table full: %v %v", i, ok, full)
		}
	}
	if w.sweeps != 1 {
		t.Fatalf("SECURE: %d sweeps for 1000 refused calls within SweepEvery", w.sweeps)
	}
	if _, full := w.AllowBounded("again", t0.Add(SweepEvery), max); !full || w.sweeps != 2 {
		t.Fatalf("SweepEvery later: full %v, %d sweeps", full, w.sweeps)
	}
	// Every key aged out: the next sweep makes room.
	if ok, full := w.AllowBounded("later", t0.Add(time.Hour+2*SweepEvery), max); !ok || full {
		t.Fatalf("once aged out: %v %v", ok, full)
	}
	// Add sweeps on the same schedule past sweepAt.
	a := New(1, time.Hour)
	for i := 0; i < sweepAt+500; i++ {
		a.Add(fmt.Sprintf("k%d", i), t0)
	}
	if a.sweeps != 1 {
		t.Fatalf("SECURE: Add swept %d times within SweepEvery", a.sweeps)
	}
}
