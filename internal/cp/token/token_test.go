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

package token_test

import (
	"regexp"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
)

func TestNewID(t *testing.T) {
	re := regexp.MustCompile(`^m_[0-7][0-9A-HJKMNP-TV-Z]{25}$`)
	now := time.UnixMilli(1_800_000_000_123)
	a, b := token.NewID("m", now), token.NewID("m", now)
	if !re.MatchString(a) || a == b || a[:12] != b[:12] {
		t.Fatalf("%s %s", a, b)
	}
	// The time prefix sorts with time.
	if later := token.NewID("m", now.Add(time.Millisecond)); later[:12] <= a[:12] {
		t.Fatalf("%s !> %s", later, a)
	}
	if id := token.RandomID16(); len(id) != 22 {
		t.Fatal(id)
	} else if raw, err := protocol.DecodeBase64URL(id); err != nil || len(raw) != 16 {
		t.Fatal(id, err)
	}
}

func TestRateLimitWindow(t *testing.T) {
	w := ratelimit.New(3, time.Minute)
	t0 := time.Unix(1000, 0)
	for i := 0; i < 3; i++ {
		if !w.Allow("k", t0.Add(time.Duration(i)*time.Second)) {
			t.Fatalf("event %d refused", i)
		}
	}
	if w.Allow("k", t0.Add(10*time.Second)) || !w.Allow("other", t0) {
		t.Fatal("limit not per key")
	}
	if !w.Allow("k", t0.Add(time.Minute+time.Second)) {
		t.Fatal("window did not slide")
	}
	if n := w.Add("x", t0); n != 1 || w.Count("x", t0.Add(2*time.Minute)) != 0 {
		t.Fatal("count")
	}
}
