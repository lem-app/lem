// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/store"
)

// A session takes its time before it waits for the write lock, so its write can land after a newer session's.
func TestALateWriteLeavesWhenAMachineWasLastSeen(t *testing.T) {
	ctx := context.Background()
	for name, late := range map[string]func(*store.DB, string, time.Time) error{
		"of a session's start": func(db *store.DB, id string, at time.Time) error { return db.RecordHello(ctx, id, "lem-0.1.4", at) },
		"of a session's end":   func(db *store.DB, id string, at time.Time) error { return db.TouchMachine(ctx, id, at) },
	} {
		t.Run(name, func(t *testing.T) {
			db, _, seed, listed := openReader(t)
			id, left := seed.Machines[0], listed.Add(time.Minute)
			if err := errors.Join(db.TouchMachine(ctx, id, listed), db.TouchMachine(ctx, id, left), late(db, id, listed)); err != nil {
				t.Fatal(err)
			}
			if m, err := db.MachineByID(ctx, id); err != nil || !m.LastSeenAt.Equal(left) {
				t.Errorf("last seen %v, want %v (%v)", m.LastSeenAt, left, err)
			}
			offline := func() bool { return false }
			if _, err := db.RevokeUnseenMachine(ctx, id, listed, offline, left, audit.Event{Type: audit.MachineRevoked}); !errors.Is(err, store.ErrMachineSeen) {
				t.Errorf("removed as not seen since %v: %v", listed, err)
			}
		})
	}
}
