// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Nobody can renew access at a machine that is off, and none lasts longer than this: what the machine
// still held of it has ended by itself.
const MachineRevocationWait = 90 * 24 * time.Hour

type MachineGrant struct {
	wire.MachineGrantItem
	Revoked bool
}

// PutMachineGrants replaces the machine's list with the one it reports, and returns those of it that it
// is to give up: the owner took them away before, or the machine they name is no longer the account's.
// A report that changes nothing takes no write lock: a machine may send one as often as any message.
func (d *DB) PutMachineGrants(ctx context.Context, machineID string, items []wire.MachineGrantItem, now time.Time) (revoked []string, err error) {
	report := make(map[string]reportedGrant, len(items))
	for _, it := range items {
		item, err := json.Marshal(it)
		if err != nil {
			return nil, err
		}
		report[it.ID] = reportedGrant{it.Grantee.Machine, string(item)}
	}
	c, err := changesTo(ctx, d.db, machineID, report)
	if err != nil {
		return nil, err
	}
	if len(c.dropped)+len(c.differing) == 0 && !c.granteeGone {
		return revokedGrants(ctx, d.db, machineID)
	}
	err = d.tx(ctx, func(tx *sql.Tx) error {
		c, err := changesTo(ctx, tx, machineID, report)
		if err != nil {
			return err
		}
		for _, id := range c.dropped {
			if _, err := tx.ExecContext(ctx, `DELETE FROM machine_grants WHERE machine_id = ? AND grant_id = ?`, machineID, id); err != nil {
				return err
			}
		}
		for _, id := range c.differing {
			if _, err := tx.ExecContext(ctx, `INSERT INTO machine_grants (machine_id, grant_id, grantee_machine_id, item)
				VALUES (?, ?, ?, ?) ON CONFLICT (machine_id, grant_id) DO UPDATE SET
				grantee_machine_id = excluded.grantee_machine_id, item = excluded.item`,
				machineID, id, report[id].grantee, report[id].item); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE machine_grants SET revoked_at = ?2 WHERE machine_id = ?1 AND `+granteeGone,
			machineID, unix(now)); err != nil {
			return err
		}
		revoked, err = revokedGrants(ctx, tx, machineID)
		return err
	})
	return revoked, err
}

type reportedGrant struct{ grantee, item string }

type grantChanges struct {
	dropped, differing []string
	granteeGone        bool
}

// ?1 is the machine that reports. That a machine is gone is for its own account alone to know.
const granteeGone = `revoked_at IS NULL AND grantee_machine_id IN (SELECT id FROM machines WHERE status != 'active'
	AND tenant_id = (SELECT tenant_id FROM machines WHERE id = ?1))`

func changesTo(ctx context.Context, q reader, machineID string, report map[string]reportedGrant) (c grantChanges, err error) {
	var active bool
	if err := q.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM machines WHERE id = ?1 AND status = 'active'),
		EXISTS (SELECT 1 FROM machine_grants WHERE machine_id = ?1 AND `+granteeGone+`)`, machineID).Scan(&active, &c.granteeGone); err != nil {
		return c, err
	}
	if !active {
		return c, ErrNotFound
	}
	rows, err := q.QueryContext(ctx, `SELECT grant_id, item FROM machine_grants WHERE machine_id = ?`, machineID)
	if err != nil {
		return c, err
	}
	defer rows.Close()
	same := make(map[string]bool, len(report))
	for rows.Next() {
		var id, item string
		if err := rows.Scan(&id, &item); err != nil {
			return c, err
		}
		if r, listed := report[id]; !listed {
			c.dropped = append(c.dropped, id)
		} else {
			same[id] = r.item == item
		}
	}
	for id := range report {
		if !same[id] {
			c.differing = append(c.differing, id)
		}
	}
	return c, rows.Err()
}

type reader interface {
	queryer
	rowsQueryer
}

func revokedGrants(ctx context.Context, q rowsQueryer, machineID string) ([]string, error) {
	rows, err := q.QueryContext(ctx, `SELECT grant_id FROM machine_grants
		WHERE machine_id = ? AND revoked_at IS NOT NULL ORDER BY grant_id`, machineID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

func (d *DB) RevokedMachineGrants(ctx context.Context, machineID string) ([]string, error) {
	return revokedGrants(ctx, d.db, machineID)
}

func (d *DB) MachineGrants(ctx context.Context, machineID string) ([]MachineGrant, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT item, revoked_at IS NOT NULL FROM machine_grants
		WHERE machine_id = ? ORDER BY grant_id`, machineID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []MachineGrant
	for rows.Next() {
		var item []byte
		var g MachineGrant
		if err := rows.Scan(&item, &g.Revoked); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(item, &g.MachineGrantItem); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// RevokeMachineGrant takes away what the machine last listed, whether or not it is there to be told.
// Asked again it keeps the first time.
func (d *DB) RevokeMachineGrant(ctx context.Context, machineID, grantID string, now time.Time, ev audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		var revoked bool
		err := tx.QueryRowContext(ctx, `SELECT revoked_at IS NOT NULL FROM machine_grants WHERE machine_id = ? AND grant_id = ?`,
			machineID, grantID).Scan(&revoked)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			return ErrNotFound
		case err != nil || revoked:
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE machine_grants SET revoked_at = ? WHERE machine_id = ? AND grant_id = ?`,
			unix(now), machineID, grantID); err != nil {
			return err
		}
		ev.Type, ev.MachineID, ev.GrantID = audit.MachineAccessRevoked, machineID, grantID
		return insertAudit(ctx, tx, now, ev)
	})
}

// machineGone runs in the removal's transaction: what the machine listed goes with it, and what the
// account's other machines gave it is taken away.
func machineGone(ctx context.Context, tx *sql.Tx, machineID string, now time.Time) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM machine_grants WHERE machine_id = ?`, machineID); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `UPDATE machine_grants SET revoked_at = ?1 WHERE grantee_machine_id = ?2 AND revoked_at IS NULL
		AND machine_id IN (SELECT id FROM machines WHERE tenant_id = (SELECT tenant_id FROM machines WHERE id = ?2))`,
		unix(now), machineID)
	return err
}

// MachinesToTell are those of its account that still list access of a machine that is gone.
func (d *DB) MachinesToTell(ctx context.Context, grantee string) (map[string][]string, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT machine_id, grant_id FROM machine_grants
		WHERE grantee_machine_id = ?1 AND revoked_at IS NOT NULL
		AND machine_id IN (SELECT id FROM machines WHERE tenant_id = (SELECT tenant_id FROM machines WHERE id = ?1))
		ORDER BY machine_id, grant_id`, grantee)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string][]string{}
	for rows.Next() {
		var machine, grant string
		if err := rows.Scan(&machine, &grant); err != nil {
			return nil, err
		}
		out[machine] = append(out[machine], grant)
	}
	return out, rows.Err()
}

func (d *DB) DropOldMachineRevocations(ctx context.Context, now time.Time) error {
	_, err := d.exec(ctx, `DELETE FROM machine_grants WHERE revoked_at <= ?`, unix(now.Add(-MachineRevocationWait)))
	return err
}
