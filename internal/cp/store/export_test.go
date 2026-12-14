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

package store

import (
	"context"
	"database/sql"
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

func ReaderSQL(r *Reader) *sql.DB { return r.db }

func MachineNoticesSQL() string { return machineNoticesSQL }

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
