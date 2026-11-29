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

// UnconditionalConsume replaces the atomic consume with an update that
// matches the row whatever its state, for N-09's "index alone" run, and
// returns a function that restores it. Test only.
func UnconditionalConsume() (restore func()) {
	saved := consumeEnrollmentSQL
	consumeEnrollmentSQL = `UPDATE enrollments SET consumed_at = ?, status = 'confirmed' WHERE id = ? AND ? IS NOT NULL`
	return func() { consumeEnrollmentSQL = saved }
}

// MachineNoticesSQL is the notices query, for its plan test.
func MachineNoticesSQL() string { return machineNoticesSQL }

// Migrate runs migrate with a custom history.
func Migrate(ctx context.Context, db *sql.DB, steps []Migration) error {
	m := make([]migration, len(steps))
	for i, s := range steps {
		m[i] = migration{version: s.Version, name: s.Name, sql: s.SQL}
	}
	return migrate(ctx, db, m)
}

// Migration mirrors migration for tests.
type Migration struct {
	Version int
	Name    string
	SQL     string
}

// Migrations returns the real history.
func Migrations() []Migration {
	out := make([]Migration, len(migrations))
	for i, m := range migrations {
		out[i] = Migration{Version: m.version, Name: m.name, SQL: m.sql}
	}
	return out
}
