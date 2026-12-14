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

// A handle already recorded keeps its user and pool: two (user, pool) pairs share one only
// by an 80-bit collision.
func (d *DB) PutRelayHandle(ctx context.Context, handle, userID, pool string) error {
	_, err := d.db.ExecContext(ctx, `INSERT INTO relay_handles (handle, user_id, pool) VALUES (?, ?, ?)
		ON CONFLICT (handle) DO NOTHING`, handle, userID, pool)
	return err
}

func (d *DB) RelayUsage(ctx context.Context, userID, pool, month string) (int64, error) {
	var n int64
	err := d.db.QueryRowContext(ctx, `SELECT bytes FROM relay_usage WHERE user_id = ? AND pool = ? AND month = ?`,
		userID, pool, month).Scan(&n)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return n, err
}

func (d *DB) RelayMeterSeen(ctx context.Context) (time.Time, error) {
	var at sql.NullInt64
	if err := d.db.QueryRowContext(ctx, `SELECT max(seen_at) FROM relay_meter`).Scan(&at); err != nil {
		return time.Time{}, err
	}
	if !at.Valid {
		return time.Time{}, nil
	}
	return fromUnix(at.Int64), nil
}

type RelayReport struct {
	Boot  string
	Seq   int64
	Usage map[string]int64
	Span  time.Duration
}

type RelayAccount struct {
	UserID string
	Pool   string
}

type RelayApplied struct {
	Duplicate bool
	Charged   map[RelayAccount]int64
	Clamped   map[RelayAccount]int64
	Unknown   int64
}

// Each user's pool is charged at most rate × the longest of the time since the previous counted
// report, the report's span and minElapsed: rate is what one handle's user-quota can carry.
func (d *DB) ApplyRelayReport(ctx context.Context, rep RelayReport, now time.Time, rate int64,
	minElapsed time.Duration) (RelayApplied, error) {
	out := RelayApplied{Charged: map[RelayAccount]int64{}, Clamped: map[RelayAccount]int64{}}
	month := Month(now)
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var last sql.NullInt64
		switch err := tx.QueryRowContext(ctx, `SELECT seq FROM relay_meter WHERE coturn_boot = ?`, rep.Boot).Scan(&last); {
		case errors.Is(err, sql.ErrNoRows):
		case err != nil:
			return err
		}
		if last.Valid && rep.Seq <= last.Int64 {
			out.Duplicate = true
		} else {
			var prev sql.NullInt64
			if err := tx.QueryRowContext(ctx, `SELECT max(seen_at) FROM relay_meter`).Scan(&prev); err != nil {
				return err
			}
			elapsed := max(minElapsed, rep.Span)
			if prev.Valid {
				elapsed = max(elapsed, now.Sub(fromUnix(prev.Int64)))
			}
			limit := int64(elapsed.Seconds() * float64(rate))
			if _, err := tx.ExecContext(ctx, `INSERT INTO relay_meter (coturn_boot, seq, seen_at) VALUES (?, ?, ?)
				ON CONFLICT (coturn_boot) DO UPDATE SET seq = excluded.seq, seen_at = excluded.seen_at`,
				rep.Boot, rep.Seq, unix(now)); err != nil {
				return err
			}
			perAccount := map[RelayAccount]int64{}
			for h, n := range rep.Usage {
				if n <= 0 {
					continue
				}
				var a RelayAccount
				switch err := tx.QueryRowContext(ctx, `SELECT user_id, pool FROM relay_handles WHERE handle = ?`, h).
					Scan(&a.UserID, &a.Pool); {
				case errors.Is(err, sql.ErrNoRows):
					out.Unknown += n
					continue
				case err != nil:
					return err
				}
				perAccount[a] += n
			}
			for a, n := range perAccount {
				if n > limit {
					out.Clamped[a] = n - limit
					n = limit
				}
				if n <= 0 {
					continue
				}
				if _, err := tx.ExecContext(ctx, `INSERT INTO relay_usage (user_id, pool, month, bytes) VALUES (?, ?, ?, ?)
					ON CONFLICT (user_id, pool, month) DO UPDATE SET bytes = bytes + excluded.bytes`,
					a.UserID, a.Pool, month, n); err != nil {
					return err
				}
				out.Charged[a] = n
			}
		}
		return nil
	})
	return out, err
}

type RelayHandle struct {
	Handle string
	UserID string
	Pool   string
	Bytes  int64
}

func (d *DB) RelayHandleUsage(ctx context.Context, month string) ([]RelayHandle, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT h.handle, h.user_id, h.pool, coalesce(u.bytes, 0) FROM relay_handles h
		LEFT JOIN relay_usage u ON u.user_id = h.user_id AND u.pool = h.pool AND u.month = ? ORDER BY h.handle`, month)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []RelayHandle
	for rows.Next() {
		var h RelayHandle
		if err := rows.Scan(&h.Handle, &h.UserID, &h.Pool, &h.Bytes); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

func Month(t time.Time) string { return t.UTC().Format("2006-01") }
