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

package server_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/reports"
	"github.com/lem-app/lem/internal/cp/server"
	"github.com/lem-app/lem/internal/cp/store"
)

// syncBuffer is a log sink the core's goroutines may write while the test
// reads it.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// SECURE: a control plane started without a plans block says at start that
// sharing and publishing are not limited, so a hosted configuration that
// lost its block does not run unlimited unnoticed; with one, it says
// nothing of the kind.
func TestNoPlansWarns(t *testing.T) {
	var logs syncBuffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	cptest.New(t)
	if !strings.Contains(logs.String(), "level=WARN") || !strings.Contains(logs.String(), server.NoPlansWarning) {
		t.Fatalf("SECURE: no warning at a start without plans:\n%s", logs.String())
	}
	var with syncBuffer
	slog.SetDefault(slog.New(slog.NewTextHandler(&with, nil)))
	cptest.New(t, cptest.WithPlans(entitlements.FreePlan(0).PlanValues()))
	if strings.Contains(with.String(), server.NoPlansWarning) {
		t.Fatalf("a warning with plans:\n%s", with.String())
	}
}

// A report is kept a year (ADR-0011 §12.4): Core.PruneReports, which Run
// calls every ReportPruneInterval, deletes it once it is older, and not
// before. The core's intake files reports; with no grants yet, one naming
// a grant is refused.
func TestReportRetention(t *testing.T) {
	ctx := context.Background()
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	_, _, uid := b.Me()
	if _, err := h.Core.Reports.Submit(ctx, reports.Submission{Network: "198.51.100.0/24", SubjectGrantID: "shr_1",
		Reason: "spam"}); !errors.Is(err, reports.ErrNoSuchGrant) {
		t.Fatalf("a grant before grants exist: %v", err)
	}
	if _, err := h.Core.Reports.Submit(ctx, reports.Submission{Network: "198.51.100.0/24", SubjectUserID: uid,
		Reason: "spam"}); err != nil {
		t.Fatal(err)
	}
	h.Clock.Advance(store.ReportRetention - time.Minute)
	if n, err := h.Core.PruneReports(ctx); err != nil || n != 0 {
		t.Fatalf("within the year: %d %v", n, err)
	}
	h.Clock.Advance(2 * time.Minute)
	if n, err := h.Core.PruneReports(ctx); err != nil || n != 1 {
		t.Fatalf("past the year: %d %v", n, err)
	}
	if rs, _ := h.Core.DB.Reports(ctx); len(rs) != 0 {
		t.Fatalf("left %+v", rs)
	}
}
