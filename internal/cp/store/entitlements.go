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
	"encoding/json"
	"errors"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
)

type EntitlementOverride struct {
	UserID string
	Key    string
	Value  int64 // -1 is unlimited
	SetAt  time.Time
	Note   string
}

type EntitlementRows struct {
	Plan      string
	Overrides []EntitlementOverride
}

func (d *DB) UserEntitlementRows(ctx context.Context, userID string) (EntitlementRows, error) {
	m, err := d.EntitlementRowsOf(ctx, []string{userID})
	if err != nil {
		return EntitlementRows{}, err
	}
	r, ok := m[userID]
	if !ok {
		return EntitlementRows{}, ErrNotFound
	}
	return r, nil
}

// Two reads, no transaction: an operator's change between them is seen by the next lookup.
func (d *DB) EntitlementRowsOf(ctx context.Context, ids []string) (map[string]EntitlementRows, error) {
	out := map[string]EntitlementRows{}
	if len(ids) == 0 {
		return out, nil
	}
	list, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	rows, err := d.db.QueryContext(ctx, `SELECT id, plan FROM users WHERE id IN (SELECT value FROM json_each(?))`,
		string(list))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, plan string
		if err := rows.Scan(&id, &plan); err != nil {
			return nil, err
		}
		out[id] = EntitlementRows{Plan: plan}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	ov, err := d.db.QueryContext(ctx, `SELECT user_id, key, value, set_at, note FROM entitlement_overrides
		WHERE user_id IN (SELECT value FROM json_each(?)) ORDER BY user_id, key`, string(list))
	if err != nil {
		return nil, err
	}
	defer ov.Close()
	for ov.Next() {
		var o EntitlementOverride
		var at int64
		if err := ov.Scan(&o.UserID, &o.Key, &o.Value, &at, &o.Note); err != nil {
			return nil, err
		}
		o.SetAt = fromUnix(at)
		if r, ok := out[o.UserID]; ok {
			r.Overrides = append(r.Overrides, o)
			out[o.UserID] = r
		}
	}
	return out, ov.Err()
}

func (d *DB) SetUserPlan(ctx context.Context, userID, plan string, now time.Time, ev audit.Event) (changed bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		var old string
		err := tx.QueryRowContext(ctx, `SELECT plan FROM users WHERE id = ?`, userID).Scan(&old)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil || old == plan {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE users SET plan = ? WHERE id = ?`, plan, userID); err != nil {
			return err
		}
		changed = true
		return insertAudit(ctx, tx, now, ev)
	})
	return changed, err
}

func (d *DB) SetEntitlementOverride(ctx context.Context, o EntitlementOverride, ev audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		if _, err := userByID(ctx, tx, o.UserID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO entitlement_overrides (user_id, key, value, set_at, note)
			VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, key) DO UPDATE SET
			value = excluded.value, set_at = excluded.set_at, note = excluded.note`,
			o.UserID, o.Key, o.Value, unix(o.SetAt), o.Note); err != nil {
			return err
		}
		return insertAudit(ctx, tx, o.SetAt, ev)
	})
}

func (d *DB) ClearEntitlementOverride(ctx context.Context, userID, key string, now time.Time,
	ev audit.Event) (cleared bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		if _, err := userByID(ctx, tx, userID); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx, `DELETE FROM entitlement_overrides WHERE user_id = ? AND key = ?`, userID, key)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n == 0 {
			return err
		}
		cleared = true
		return insertAudit(ctx, tx, now, ev)
	})
	return cleared, err
}
