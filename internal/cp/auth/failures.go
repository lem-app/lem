// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package auth

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
)

const (
	FailuresPerNetPerHour = MaxLoginAttemptsPerNet
	FailuresPerHour       = 1000
	failureNetworks       = 10000
	allFailures           = "all"
)

// failures bounds the audit rows of sign-ins that failed before anyone was signed in: anyone can
// cause one as often as they like. Rows already written stay, so a flood cannot push one out.
type failures struct {
	network *ratelimit.Window
	all     *ratelimit.Window

	mu       sync.Mutex
	lastWarn map[string]time.Time
}

func newFailures() *failures {
	return &failures{
		network:  ratelimit.New(FailuresPerNetPerHour, time.Hour),
		all:      ratelimit.New(FailuresPerHour, time.Hour),
		lastWarn: map[string]time.Time{},
	}
}

func (f *failures) allow(ip string, now time.Time) bool {
	ok, full := f.network.AllowBounded(httpx.Network(ip, 24, 48), now, failureNetworks)
	switch {
	case !ok && !full:
		f.warnOnce("one network", FailuresPerNetPerHour, now)
		return false
	case full || !f.all.Allow(allFailures, now):
		f.warnOnce("all networks", FailuresPerHour, now)
		return false
	}
	return true
}

func (f *failures) warnOnce(from string, limit int, now time.Time) {
	f.mu.Lock()
	last, warned := f.lastWarn[from]
	due := !warned || now.Sub(last) >= time.Hour
	if due {
		f.lastWarn[from] = now
	}
	f.mu.Unlock()
	if due {
		slog.Warn(fmt.Sprintf("cp: more than %d sign-in failures an hour from %s: the rest are not in the audit log", limit, from))
	}
}

func (s *Service) recordSignInFailed(ctx context.Context, reason, ip string) {
	if !s.failures.allow(ip, s.now()) {
		return
	}
	if err := s.db.Record(ctx, audit.Event{Type: audit.SignInFailed, Reason: reason, ClientIP: ip}); err != nil {
		slog.Error("cp: audit", "err", err)
	}
}
