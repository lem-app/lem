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

package enroll

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/ratelimit"
)

// Limits are the enrollment rate limits.
//
// Only the per-requester limits ever refuse: per IPv4 address, IPv6 /64
// and IPv6 /48 for starts (ADR-0002 §6), per user for wrong user codes
// (review R1: per session could be reset by signing in again). The global
// limits never refuse anyone: past them the CP raises an audit alert, once
// per window, and slows every request of that kind by Slowdown, so one
// actor cannot close enrollment for everyone (review R1, R2).
type Limits struct {
	StartsPerNet        int // per IPv4 address or IPv6 /64, per hour
	StartsPerWideNet    int // per IPv6 /48, per hour
	StartsGlobal        int // well-formed starts per hour before the alert and slowdown
	MaxPendingPerNet    int
	CodeFailuresPerUser int // wrong user codes per user per CodeFailureWindow
	CodeFailuresGlobal  int // wrong user codes per CodeFailureWindow before the alert and slowdown
	Slowdown            time.Duration
}

// DefaultLimits are the production values.
var DefaultLimits = Limits{
	StartsPerNet:        StartsPerNetPerHour,
	StartsPerWideNet:    100,
	StartsGlobal:        StartsGlobalPerHour,
	MaxPendingPerNet:    MaxPendingPerNet,
	CodeFailuresPerUser: CodeFailuresPerUser,
	CodeFailuresGlobal:  CodeFailuresGlobal,
	Slowdown:            time.Second,
}

// Options are New's optional inputs.
type Options struct {
	// Limits replaces DefaultLimits when non-nil.
	Limits *Limits
	// OnMachineChanged hears of a machine whose key or epoch changed (a
	// re-enrollment that replaced it, ADR-0002 §11), so live sessions holding
	// the old key end and the new epoch is pushed.
	OnMachineChanged func(ctx context.Context, machineID string)
	// Sleep waits for the slowdown; nil waits on the wall clock, returning
	// early if the request ends.
	Sleep func(ctx context.Context, d time.Duration)
}

func sleepCtx(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

// flood is a global counter that alerts and slows down, never refuses.
type flood struct {
	w     *ratelimit.Window
	alert audit.Type

	mu        sync.Mutex
	lastAlert time.Time
}

func newFlood(limit int, per time.Duration, alert audit.Type) *flood {
	return &flood{w: ratelimit.New(limit, per), alert: alert}
}

// over reports whether the global count is past its limit now.
func (f *flood) over(now time.Time) bool { return f.w.Exceeded("all", now) }

// add counts one event and, the first time in a window that the limit is
// passed, records the alert.
func (f *flood) add(ctx context.Context, rec audit.Recorder, now time.Time) {
	if f.w.Add("all", now) <= f.w.Limit {
		return
	}
	f.mu.Lock()
	due := f.lastAlert.IsZero() || now.Sub(f.lastAlert) >= f.w.Per
	if due {
		f.lastAlert = now
	}
	f.mu.Unlock()
	if due {
		if err := rec.Record(ctx, audit.Event{Type: f.alert, Reason: "global_limit"}); err != nil {
			slog.Error("cp: audit", "err", err)
		}
	}
}
