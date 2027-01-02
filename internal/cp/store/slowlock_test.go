// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"bytes"
	"context"
	"database/sql"
	"log/slog"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/store"
)

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func captureLog(t *testing.T) *syncBuf {
	t.Helper()
	buf := &syncBuf{}
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(buf, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return buf
}

// A write that waits on another holder of the lock says so, and names itself.
func TestSlowLockWaitIsLogged(t *testing.T) {
	t.Cleanup(store.SlowLockAfter(50 * time.Millisecond))
	logs := captureLog(t)
	path := filepath.Join(t.TempDir(), "cp.db")
	db := open(t, path)

	q := url.Values{}
	q.Add("_pragma", "busy_timeout(10000)")
	q.Set("_txlock", "immediate")
	other, err := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: path, RawQuery: q.Encode()}).String())
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	tx, err := other.Begin()
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		time.Sleep(300 * time.Millisecond)
		tx.Rollback() //nolint:errcheck
	}()

	if _, err := db.PruneEnrollments(context.Background(), time.Now()); err != nil {
		t.Fatal(err)
	}
	out := logs.String()
	if !strings.Contains(out, "store: write lock slow") || !strings.Contains(out, "op=PruneEnrollments") {
		t.Fatalf("no slow-lock line naming PruneEnrollments:\n%s", out)
	}
	if !strings.Contains(out, "waited_ms=") {
		t.Fatalf("the line does not say how long it waited:\n%s", out)
	}
}

// A write that holds the lock long says so, and names itself; a quick one says nothing.
func TestSlowLockHoldIsLogged(t *testing.T) {
	t.Cleanup(store.SlowLockAfter(time.Hour))
	logs := captureLog(t)
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))

	if err := db.HoldWriteLock(context.Background(), 0); err != nil {
		t.Fatal(err)
	}
	if out := logs.String(); out != "" {
		t.Fatalf("a quick write logged:\n%s", out)
	}
	store.SlowLockAfter(50 * time.Millisecond)
	if err := db.HoldWriteLock(context.Background(), 200*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	out := logs.String()
	if !strings.Contains(out, "store: write lock slow") || !strings.Contains(out, "op=HoldWriteLock") ||
		!strings.Contains(out, "held_ms=") {
		t.Fatalf("no slow-lock line naming the holder:\n%s", out)
	}
}

// A sweep that finds nothing asks for no write lock, which a request may be waiting for.
func TestSweepWithNothingDueTakesNoWriteLock(t *testing.T) {
	db := open(t, filepath.Join(t.TempDir(), "cp.db"))
	held, err := db.SQL().Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer held.Rollback() //nolint:errcheck
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for name, sweep := range map[string]func(context.Context, time.Time) ([]store.Share, error){
		"expired": db.Sweep, "disabled owners": db.EndSharesOfDisabledOwners,
		"disabled grantees": db.RevokeSharesOfDisabledGrantees, "removed machines": db.EndSharesOfRemovedMachines,
	} {
		if _, err := sweep(ctx, time.Now()); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := db.ScrubInviteEmails(ctx, time.Now()); err != nil {
		t.Errorf("invitations' addresses: %v", err)
	}
}
