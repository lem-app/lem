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

// Workspace is a user's stored workspace document: the revision of the
// last write (0 when there is none) and its state, the canonical JSON the
// caller checked before storing it (nil when there is none).
type Workspace struct {
	Revision int64
	State    []byte
}

// Workspace reads the user's workspace document; revision 0 and no state
// when the user has none.
func (d *DB) Workspace(ctx context.Context, userID string) (Workspace, error) {
	return readWorkspace(ctx, d.db, userID)
}

// workspaceRace runs between PutWorkspace's read and its write: nil but
// in tests, which move the row there (export_test.go).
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

// PutWorkspace stores state as the user's workspace if base is still the
// stored revision (0: none stored yet), as revision base+1, and reports
// stored true with that document. Otherwise nothing is written, and it
// returns the stored document with stored false: the caller answers the
// conflict with it. The read and the write are one transaction, so two
// writers naming the same revision cannot both succeed; and the write
// itself is conditional too (the UPDATE names the revision, the INSERT
// meets the primary key), so a write that finds the row moved under it is
// a conflict, never a lost update nor an error.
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
			// Another first write got there: a conflict.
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
					lost = true // the revision moved on: a conflict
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
