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
	"errors"
	"time"
)

type Workspace struct {
	Revision int64
	State    []byte
}

func (d *DB) Workspace(ctx context.Context, userID string) (Workspace, error) {
	return readWorkspace(ctx, d.db, userID)
}

// nil outside tests.
var workspaceRace func(ctx context.Context, tx *sql.Tx, userID string) error

type queryRower interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func readWorkspace(ctx context.Context, q queryRower, userID string) (Workspace, error) {
	var w Workspace
	err := q.QueryRowContext(ctx, `SELECT revision, state FROM workspaces WHERE user_id = ?`, userID).
		Scan(&w.Revision, &w.State)
	if errors.Is(err, sql.ErrNoRows) {
		return Workspace{}, nil
	}
	return w, err
}

// One transaction, and the write is itself conditional (the UPDATE names the revision, the INSERT
// meets the primary key): a row moved underneath is a conflict, never a lost update.
func (d *DB) PutWorkspace(ctx context.Context, userID string, base int64, state []byte, now time.Time) (w Workspace, stored bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		cur, err := readWorkspace(ctx, tx, userID)
		if err != nil {
			return err
		}
		if cur.Revision != base {
			w = cur
			return nil
		}
		if workspaceRace != nil {
			if err := workspaceRace(ctx, tx, userID); err != nil {
				return err
			}
		}
		next := base + 1
		lost := false
		if base == 0 {
			_, err = tx.ExecContext(ctx, `INSERT INTO workspaces (user_id, revision, state, updated_at)
				VALUES (?, ?, ?, ?)`, userID, next, string(state), now.UnixMilli())
			if isUniqueViolation(err) {
				lost, err = true, nil
			}
		} else {
			var res sql.Result
			res, err = tx.ExecContext(ctx, `UPDATE workspaces SET revision = ?, state = ?, updated_at = ?
				WHERE user_id = ? AND revision = ?`, next, string(state), now.UnixMilli(), userID, base)
			if err == nil {
				var n int64
				if n, err = res.RowsAffected(); err == nil && n == 0 {
					lost = true
				}
			}
		}
		if err != nil {
			return err
		}
		if lost {
			w, err = readWorkspace(ctx, tx, userID)
			return err
		}
		w, stored = Workspace{Revision: next, State: state}, true
		return nil
	})
	if err != nil {
		return Workspace{}, false, err
	}
	return w, stored, nil
}
