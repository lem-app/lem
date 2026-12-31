// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package enroll

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/store"
)

// Only the per-source limits refuse. The global limit alerts and slows down, so one actor
// cannot close enrollment for everyone.
type Limits struct {
	StartsPerNet     int
	StartsPerWideNet int
	StartsGlobal     int
	MaxPendingPerNet int
	Slowdown         time.Duration
}

var DefaultLimits = Limits{
	StartsPerNet:     StartsPerNetPerHour,
	StartsPerWideNet: 100,
	StartsGlobal:     StartsGlobalPerHour,
	MaxPendingPerNet: MaxPendingPerNet,
	Slowdown:         time.Second,
}

type Options struct {
	Limits *Limits
	Sleep  func(ctx context.Context, d time.Duration)
	// Called once the machine is stored, before it is answered.
	OnEnrolled func(context.Context, store.Machine)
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
