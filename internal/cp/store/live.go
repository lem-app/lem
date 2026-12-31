// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

func equalHash(a, b []byte) bool {
	return len(a) > 0 && len(a) == len(b) && subtle.ConstantTimeCompare(a, b) == 1
}

// nextHash is persisted as pending before the caller sends it. alert is recorded with it on a mismatch,
// or neither is: the next sign-in would not see the mismatch again.
func (d *DB) RotateContinuity(ctx context.Context, machineID string, presentedHash, nextHash []byte, now time.Time, alert audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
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
		case equalHash(presentedHash, pending):
			cur = pending
		default:
			if err := insertAudit(ctx, tx, now, alert); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, `UPDATE machines SET continuity_cur_hash = ?, continuity_pending_hash = ?
			WHERE id = ?`, cur, nextHash, machineID)
		return err
	})
}

// Whether the machine came back with an older copy's state and its owner has not said since that it was
// them. By row and not by time: two rows may have one second. SQLite would look for the newest row through
// (type, id), past the alerts of every other account.
func (d *DB) HeldAsCopy(ctx context.Context, tenantID, machineID string) (held bool, err error) {
	err = d.db.QueryRowContext(ctx, heldAsCopySQL, tenantID, machineID,
		string(audit.MachineCloneAlert), string(audit.MachineCopySeen)).Scan(&held)
	return held, err
}

// CopySeen lifts the hold. Where there is none it leaves no record.
func (d *DB) CopySeen(ctx context.Context, machineID string, now time.Time, ev audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		var held bool
		if err := tx.QueryRowContext(ctx, heldAsCopySQL, ev.TenantID, machineID,
			string(audit.MachineCloneAlert), string(audit.MachineCopySeen)).Scan(&held); err != nil || !held {
			return err
		}
		ev.Type, ev.MachineID = audit.MachineCopySeen, machineID
		return insertAudit(ctx, tx, now, ev)
	})
}

const heldAsCopySQL = `SELECT
	coalesce((SELECT max(id) FROM audit_events INDEXED BY audit_events_tenant_type_at WHERE tenant_id = ?1 AND type = ?3 AND machine_id = ?2), 0) >
	coalesce((SELECT max(id) FROM audit_events INDEXED BY audit_events_tenant_type_at WHERE tenant_id = ?1 AND type = ?4 AND machine_id = ?2), 0)`

func (d *DB) AckContinuity(ctx context.Context, machineID string, pendingHash []byte) error {
	_, err := d.exec(ctx, `UPDATE machines SET continuity_cur_hash = continuity_pending_hash,
		continuity_pending_hash = NULL WHERE id = ? AND continuity_pending_hash = ?`, machineID, pendingHash)
	return err
}

// The version is display text, never acted on.
func (d *DB) RecordHello(ctx context.Context, machineID, engineVersion string, now time.Time) error {
	_, err := d.exec(ctx, `UPDATE machines SET last_seen_at = max(coalesce(last_seen_at, 0), ?), engine_version = ? WHERE id = ?`,
		unix(now), engineVersion, machineID)
	return err
}

func (d *DB) TouchMachine(ctx context.Context, machineID string, now time.Time) error {
	_, err := d.exec(ctx, `UPDATE machines SET last_seen_at = max(coalesce(last_seen_at, 0), ?) WHERE id = ?`, unix(now), machineID)
	return err
}

func (d *DB) RecordAt(ctx context.Context, at time.Time, e audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error { return insertAudit(ctx, tx, at, e) })
}

type Inventory struct {
	MachineID string
	StateID   string
	Seq       uint64
	Resources []byte
	Unknown   []byte
	UpdatedAt time.Time
}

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

func (d *DB) PutInventory(ctx context.Context, inv Inventory) error {
	if !bytes.HasPrefix(inv.Resources, []byte("[")) || !bytes.HasPrefix(inv.Unknown, []byte("[")) {
		return errors.New("store: inventory lists must be JSON arrays")
	}
	_, err := d.exec(ctx, `INSERT INTO inventories (machine_id, state_id, seq, resources, unknown, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (machine_id) DO UPDATE SET state_id = excluded.state_id, seq = excluded.seq,
			resources = excluded.resources, unknown = excluded.unknown, updated_at = excluded.updated_at`,
		inv.MachineID, inv.StateID, inv.Seq, string(inv.Resources), string(inv.Unknown), unix(inv.UpdatedAt))
	return err
}
