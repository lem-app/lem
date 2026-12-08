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

// The relay allowance's tables (ADR-0006 Appendix C, migration 7; the pools,
// ADR-0015 §8.4, migration 18). A pool is "own" or "shared"
// (internal/cp/turn.Pool): each user has a handle, and a month's usage, in
// each.

// PutRelayHandle records that handle is userID's handle of pool. A handle
// already recorded keeps its user and pool: handles are HMACs of user IDs
// under a key per pool, so two (user, pool) pairs share one only by an
// 80-bit collision.
func (d *DB) PutRelayHandle(ctx context.Context, handle, userID, pool string) error {
	_, err := d.db.ExecContext(ctx, `INSERT INTO relay_handles (handle, user_id, pool) VALUES (?, ?, ?)
		ON CONFLICT (handle) DO NOTHING`, handle, userID, pool)
	return err
}

// RelayUsage is userID's relayed bytes of pool in month ('YYYY-MM').
func (d *DB) RelayUsage(ctx context.Context, userID, pool, month string) (int64, error) {
	var n int64
	err := d.db.QueryRowContext(ctx, `SELECT bytes FROM relay_usage WHERE user_id = ? AND pool = ? AND month = ?`,
		userID, pool, month).Scan(&n)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return n, err
}

// RelayMeterSeen is when the last counted report arrived; zero if none has.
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

// RelayReport is one meter report, its signature already checked.
type RelayReport struct {
	Boot  string           // coturn_boot
	Seq   int64            // >= 1
	Usage map[string]int64 // handle → bytes since the previous report
	Span  time.Duration    // the time the report covers, as the meter says
}

// RelayAccount is one user's pool: what a report charges.
type RelayAccount struct {
	UserID string
	Pool   string
}

// RelayApplied is what counting a report did.
type RelayApplied struct {
	// Duplicate: (Boot, Seq) was counted before, or Seq is behind its
	// stream; nothing was counted now.
	Duplicate bool
	// Charged is the bytes added per user and pool, after the clamp.
	Charged map[RelayAccount]int64
	// Clamped is the bytes per user and pool the clamp refused.
	Clamped map[RelayAccount]int64
	// Unknown is the bytes of handles no mint recorded, charged to no one.
	Unknown int64
}

// ApplyRelayReport counts a report once, in the UTC month of now: each
// handle's bytes go to its user's pool, at most rate × the longest of the
// time since the previous counted report, the span the report covers, and
// minElapsed, per user and pool (rate is what one handle's user-quota can
// carry, and each pool has its own handle); the rest is refused (ADR-0006
// Appendix C.5). Who is over their allowance is the caller's to say, from
// RelayHandleUsage and each user's entitlements.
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

// RelayHandle is a recorded relay handle, its user and pool, and the
// pool's relayed bytes in a month (0 when none).
type RelayHandle struct {
	Handle string
	UserID string
	Pool   string
	Bytes  int64
}

// RelayHandleUsage is every recorded handle with its user's relayed bytes
// of its pool in month ('YYYY-MM'), sorted by handle. A handle is one per
// user and pool (an HMAC of the user's ID), so this is bounded by twice the
// users who ever relayed; pools with no usage are included, for an
// allowance of 0.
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

// Month is the UTC month of t, as relay_usage keys it.
func Month(t time.Time) string { return t.UTC().Format("2006-01") }
