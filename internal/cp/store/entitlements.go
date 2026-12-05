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

// The entitlements' tables (ADR-0011 §10.3, migration 13): users.plan and
// entitlement_overrides. What a key means, and which values it takes, is
// internal/cp/entitlements'; the store keeps rows.

// EntitlementOverride is one limit changed for one user by the operator.
type EntitlementOverride struct {
	UserID string
	Key    string
	Value  int64 // -1 is unlimited
	SetAt  time.Time
	Note   string
}

// EntitlementRows is what the entitlements lookup reads for one user: the
// plan and the overrides, ordered by key.
type EntitlementRows struct {
	Plan      string
	Overrides []EntitlementOverride
}

// UserEntitlementRows reads userID's plan and overrides. ErrNotFound if
// there is no such user.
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

// EntitlementRowsOf reads the plans and overrides of the users in ids; a
// user that does not exist has no entry. Two reads, no transaction: an
// operator's change between them is seen by the next lookup.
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

// SetUserPlan sets userID's plan and records ev with it. changed is false
// when the plan was plan already, and then nothing is recorded.
// ErrNotFound if there is no such user.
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

// SetEntitlementOverride writes o, replacing the user's override of the
// same key, and records ev with it. ErrNotFound if there is no such user.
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

// ClearEntitlementOverride removes userID's override of key, so that the
// plan's value applies again, and records ev with it. cleared is false
// when there was none, and then nothing is recorded. ErrNotFound if there
// is no such user.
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
