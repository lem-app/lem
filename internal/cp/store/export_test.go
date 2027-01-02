// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store

import (
	"context"
	"database/sql"
	"time"
)

// For TestConcurrentConfirm's "index alone" run.
func UnconditionalConsume() (restore func()) {
	saved := consumeEnrollmentSQL
	consumeEnrollmentSQL = `UPDATE enrollments SET consumed_at = ?, status = 'confirmed' WHERE id = ? AND ? IS NOT NULL`
	return func() { consumeEnrollmentSQL = saved }
}

// A write of revision+1 between PutWorkspace's read and its write, as
// another writer's would be (an INSERT when none is stored).
func RaceWorkspace(state string) (restore func()) {
	workspaceRace = func(ctx context.Context, tx *sql.Tx, userID string) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO workspaces (user_id, revision, state, updated_at) VALUES (?, 1, ?, 0)
			ON CONFLICT (user_id) DO UPDATE SET revision = revision + 1, state = excluded.state`, userID, state)
		return err
	}
	return func() { workspaceRace = nil }
}

func RaceShare() (restore func()) {
	shareRace = func(ctx context.Context, tx *sql.Tx, id string) error {
		_, err := tx.ExecContext(ctx, `UPDATE shares SET state = 'cancelled', ended_at = 1, token_hash = NULL,
			revoke_pending = 0 WHERE id = ?`, id)
		return err
	}
	return func() { shareRace = nil }
}

// f runs once, between the check of the first RevokeOtherSessions and its write.
func RaceOthers(f func()) (restore func()) {
	othersRace = func() {
		othersRace = nil
		f()
	}
	return func() { othersRace = nil }
}

// f runs once, between the check of the first AddLockPart and its write.
func RaceLock(f func()) (restore func()) {
	lockRace = func() {
		lockRace = nil
		f()
	}
	return func() { lockRace = nil }
}

// f runs after each check of a lock's part, before its write.
func LockChecked(f func()) (restore func()) {
	lockRace = f
	return func() { lockRace = nil }
}

func SetLockTurnWait(d time.Duration) (restore func()) {
	lockTurnWait = d
	return func() { lockTurnWait = LockTurnWait }
}

func ReaderSQL(r *Reader) *sql.DB { return r.db }

func MachineNoticesSQL() string { return machineNoticesSQL }

const (
	RemovedByThemselvesSQL = removedByThemselvesSQL
	HeldAsCopySQL          = heldAsCopySQL
)

func Migrate(ctx context.Context, db *sql.DB, steps []Migration) error {
	m := make([]migration, len(steps))
	for i, s := range steps {
		m[i] = migration{version: s.Version, name: s.Name, sql: s.SQL, shipped: s.Shipped}
	}
	return migrate(ctx, db, m)
}

type Migration struct {
	Version int
	Name    string
	SQL     string
	Shipped string
}

func Migrations() []Migration {
	out := make([]Migration, len(migrations))
	for i, m := range migrations {
		out[i] = Migration{Version: m.version, Name: m.name, SQL: m.sql, Shipped: m.shipped}
	}
	return out
}

var (
	Emptied    = emptied
	Checkpoint = checkpoint
)

func SlowLockAfter(d time.Duration) (restore func()) {
	saved := slowLock
	slowLock = d
	return func() { slowLock = saved }
}

// A write transaction that keeps the lock for d before it commits.
func (d *DB) HoldWriteLock(ctx context.Context, hold time.Duration) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		time.Sleep(hold)
		_, err := tx.ExecContext(ctx, `UPDATE machines SET last_seen_at = last_seen_at WHERE 0`)
		return err
	})
}
