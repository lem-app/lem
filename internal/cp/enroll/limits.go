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

// Only the per-requester limits refuse (per user, not per session: signing in
// again would reset it). Global limits alert and slow down, so one actor
// cannot close enrollment for everyone.
type Limits struct {
	StartsPerNet        int
	StartsPerWideNet    int
	StartsGlobal        int
	MaxPendingPerNet    int
	CodeFailuresPerUser int
	CodeFailuresGlobal  int
	Slowdown            time.Duration
}

var DefaultLimits = Limits{
	StartsPerNet:        StartsPerNetPerHour,
	StartsPerWideNet:    100,
	StartsGlobal:        StartsGlobalPerHour,
	MaxPendingPerNet:    MaxPendingPerNet,
	CodeFailuresPerUser: CodeFailuresPerUser,
	CodeFailuresGlobal:  CodeFailuresGlobal,
	Slowdown:            time.Second,
}

type Options struct {
	Limits           *Limits
	OnMachineChanged func(ctx context.Context, machineID string)
	Sleep            func(ctx context.Context, d time.Duration)
}

func sleepCtx(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

type flood struct {
	w     *ratelimit.Window
	alert audit.Type

	mu        sync.Mutex
	lastAlert time.Time
}

func newFlood(limit int, per time.Duration, alert audit.Type) *flood {
	return &flood{w: ratelimit.New(limit, per), alert: alert}
}

func (f *flood) over(now time.Time) bool { return f.w.Exceeded("all", now) }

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
