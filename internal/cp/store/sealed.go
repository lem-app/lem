// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store

import (
	"context"
	"database/sql"
	"errors"
)

// A slot as stored: version 0 and no blob when there is none.
type Sealed struct {
	Version int64
	Blob    []byte
}

const MaxSealedBlob = 128 << 10

func (d *DB) Sealed(ctx context.Context, userID, machineID, slot string) (Sealed, error) {
	return readSealed(ctx, d.db, userID, machineID, slot)
}

func readSealed(ctx context.Context, q queryRower, userID, machineID, slot string) (Sealed, error) {
	var s Sealed
	err := q.QueryRowContext(ctx, `SELECT version, blob FROM sealed WHERE user_id = ? AND machine_id = ? AND slot = ?`,
		userID, machineID, slot).Scan(&s.Version, &s.Blob)
	if errors.Is(err, sql.ErrNoRows) {
		return Sealed{}, nil
	}
	return s, err
}

// Stored only if base is the version stored now (0: none). One transaction, and the write is
// itself conditional, so a row moved underneath is a conflict, never a lost update. Otherwise the
// slot as it is.
func (d *DB) PutSealed(ctx context.Context, userID, machineID, slot string, base int64, blob []byte) (s Sealed, stored bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		cur, err := readSealed(ctx, tx, userID, machineID, slot)
		if err != nil {
			return err
		}
		if cur.Version != base {
			s = cur
			return nil
		}
		next, lost := base+1, false
		if base == 0 {
			_, err = tx.ExecContext(ctx, `INSERT INTO sealed (user_id, machine_id, slot, version, blob) VALUES (?, ?, ?, ?, ?)`,
				userID, machineID, slot, next, blob)
			if isUniqueViolation(err) {
				lost, err = true, nil
			}
		} else {
			var res sql.Result
			res, err = tx.ExecContext(ctx, `UPDATE sealed SET version = ?, blob = ? WHERE user_id = ? AND machine_id = ? AND slot = ? AND version = ?`,
				next, blob, userID, machineID, slot, base)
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
			s, err = readSealed(ctx, tx, userID, machineID, slot)
			return err
		}
		s, stored = Sealed{Version: next, Blob: blob}, true
		return nil
	})
	if err != nil {
		return Sealed{}, false, err
	}
	return s, stored, nil
}

// Written over whatever is stored, for a slot that has one writer and keeps only its latest word.
func (d *DB) SetSealed(ctx context.Context, userID, machineID, slot string, blob []byte) error {
	_, err := d.db.ExecContext(ctx, `INSERT INTO sealed (user_id, machine_id, slot, version, blob) VALUES (?, ?, ?, 1, ?)
		ON CONFLICT (user_id, machine_id, slot) DO UPDATE SET version = version + 1, blob = excluded.blob`,
		userID, machineID, slot, blob)
	return err
}

// One machine's blob in a slot.
type MachineSealed struct {
	MachineID string
	Blob      []byte
}

// The slot of each machine the user owns now and that is not removed, in machine order: a
// machine given to another account, or removed, has its rows left out.
func (d *DB) SealedOfMachines(ctx context.Context, userID, slot string) ([]MachineSealed, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT s.machine_id, s.blob FROM sealed s JOIN machines m ON m.id = s.machine_id
		WHERE s.user_id = ? AND s.slot = ? AND m.owner_user_id = s.user_id AND m.status = 'active' ORDER BY s.machine_id`,
		userID, slot)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []MachineSealed
	for rows.Next() {
		var m MachineSealed
		if err := rows.Scan(&m.MachineID, &m.Blob); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}
