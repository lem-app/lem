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
	"bytes"
	"context"
	"crypto/subtle"
	"database/sql"
	"errors"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
)

// Continuity is how an engine's presented continuity token compared with
// the machine's (ADR-0002 §7.2).
type Continuity int

const (
	// ContinuityCurrent: the token was cur.
	ContinuityCurrent Continuity = iota
	// ContinuityPending: the token was pending (persisted, ack lost);
	// pending became cur.
	ContinuityPending
	// ContinuityMismatch: any other token, or none. The session is still
	// accepted; the caller raises machine.clone_or_rollback.
	ContinuityMismatch
)

func equalHash(a, b []byte) bool {
	return len(a) > 0 && len(a) == len(b) && subtle.ConstantTimeCompare(a, b) == 1
}

// RotateContinuity compares the presented token's hash with the machine's
// cur and pending, then stores nextHash as the new pending, persisted
// before the caller sends it (ADR-0002 App. B). On a pending match, cur
// moves to the old pending first.
func (d *DB) RotateContinuity(ctx context.Context, machineID string, presentedHash, nextHash []byte) (Continuity, error) {
	var out Continuity
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var cur, pending []byte
		err := tx.QueryRowContext(ctx, `SELECT continuity_cur_hash, continuity_pending_hash FROM machines WHERE id = ?`,
			machineID).Scan(&cur, &pending)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		switch {
		case equalHash(presentedHash, cur):
			out = ContinuityCurrent
		case equalHash(presentedHash, pending):
			out, cur = ContinuityPending, pending
		default:
			out = ContinuityMismatch
		}
		_, err = tx.ExecContext(ctx, `UPDATE machines SET continuity_cur_hash = ?, continuity_pending_hash = ?
			WHERE id = ?`, cur, nextHash, machineID)
		return err
	})
	return out, err
}

// AckContinuity makes the acknowledged pending token cur. It changes
// nothing unless pending is still pendingHash.
func (d *DB) AckContinuity(ctx context.Context, machineID string, pendingHash []byte) error {
	_, err := d.db.ExecContext(ctx, `UPDATE machines SET continuity_cur_hash = continuity_pending_hash,
		continuity_pending_hash = NULL WHERE id = ? AND continuity_pending_hash = ?`, machineID, pendingHash)
	return err
}

// RecordHello records the machine's hello: its engine was connected at now
// and runs engineVersion (the hello's engine_version, which the wire contract
// checked: printable ASCII, 1 to 64 bytes). The version is display text for
// the dashboard, never acted on (ADR-0005 implementation notes, T).
func (d *DB) RecordHello(ctx context.Context, machineID, engineVersion string, now time.Time) error {
	_, err := d.db.ExecContext(ctx, `UPDATE machines SET last_seen_at = ?, engine_version = ? WHERE id = ?`,
		unix(now), engineVersion, machineID)
	return err
}

// TouchMachine records that the machine's engine was connected at now.
func (d *DB) TouchMachine(ctx context.Context, machineID string, now time.Time) error {
	_, err := d.db.ExecContext(ctx, `UPDATE machines SET last_seen_at = ? WHERE id = ?`, unix(now), machineID)
	return err
}

// RecordAt records an audit event stamped with at.
func (d *DB) RecordAt(ctx context.Context, at time.Time, e audit.Event) error {
	return insertAudit(ctx, d.db, at, e)
}

// Inventory is the control plane's cached view of one machine (ADR-0004
// §8). Resources and Unknown are JSON arrays, already admitted by the wire
// contract (inventory_item and resource_ref).
type Inventory struct {
	MachineID string
	StateID   string
	Seq       uint64
	Resources []byte
	Unknown   []byte
	UpdatedAt time.Time
}

// InventoryOf returns a machine's view, or ErrNotFound before its first
// snapshot.
func (d *DB) InventoryOf(ctx context.Context, machineID string) (Inventory, error) {
	var inv Inventory
	var updated int64
	err := d.db.QueryRowContext(ctx, `SELECT machine_id, state_id, seq, resources, unknown, updated_at
		FROM inventories WHERE machine_id = ?`, machineID).Scan(&inv.MachineID, &inv.StateID, &inv.Seq,
		&inv.Resources, &inv.Unknown, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return Inventory{}, ErrNotFound
	}
	inv.UpdatedAt = fromUnix(updated)
	return inv, err
}

// PutInventory stores a machine's view.
func (d *DB) PutInventory(ctx context.Context, inv Inventory) error {
	if !bytes.HasPrefix(inv.Resources, []byte("[")) || !bytes.HasPrefix(inv.Unknown, []byte("[")) {
		return errors.New("store: inventory lists must be JSON arrays")
	}
	_, err := d.db.ExecContext(ctx, `INSERT INTO inventories (machine_id, state_id, seq, resources, unknown, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (machine_id) DO UPDATE SET state_id = excluded.state_id, seq = excluded.seq,
			resources = excluded.resources, unknown = excluded.unknown, updated_at = excluded.updated_at`,
		inv.MachineID, inv.StateID, inv.Seq, string(inv.Resources), string(inv.Unknown), unix(inv.UpdatedAt))
	return err
}
