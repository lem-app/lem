// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store

import (
	"context"
	"database/sql"
	"time"
)

// Whose sealed document, and which. Every read and write names all three.
type SealedKey struct {
	TenantID string
	UserID   string
	Doc      string
}

// The key a document is sealed under, wrapped for one machine: bytes, to the control plane.
type SealedWrap struct {
	MachineID string
	Wrap      []byte
}

// Revision 0: none stored.
type SealedDoc struct {
	Revision int64
	Sealed   []byte
	Wraps    []SealedWrap
}

func (d *DB) SealedDoc(ctx context.Context, k SealedKey) (SealedDoc, error) {
	return readSealed(ctx, d.db, k)
}

// One statement, so that the wraps are those of the revision read with them. Active machines only:
// a control plane of the version before removes a machine and leaves its wrap.
func readSealed(ctx context.Context, q rowsQueryer, k SealedKey) (SealedDoc, error) {
	rows, err := q.QueryContext(ctx, `SELECT revision, '' AS machine, sealed FROM sealed_docs
		WHERE tenant_id = ?1 AND user_id = ?2 AND doc = ?3
		UNION ALL SELECT 0, w.machine_id, w.wrap FROM sealed_wraps w JOIN machines m ON m.id = w.machine_id
			WHERE w.tenant_id = ?1 AND w.user_id = ?2 AND w.doc = ?3 AND m.status = 'active'
		ORDER BY machine`, k.TenantID, k.UserID, k.Doc)
	if err != nil {
		return SealedDoc{}, err
	}
	defer rows.Close()
	var doc SealedDoc
	for rows.Next() {
		var rev int64
		var w SealedWrap
		if err := rows.Scan(&rev, &w.MachineID, &w.Wrap); err != nil {
			return SealedDoc{}, err
		}
		if w.MachineID == "" {
			doc.Revision, doc.Sealed = rev, w.Wrap
			continue
		}
		doc.Wraps = append(doc.Wraps, w)
	}
	return doc, rows.Err()
}

// PutSealedDoc stores next over revision base. Another revision stored is not an error: stored is
// false and cur is what is there. ErrNotFound: a wrap names a machine that is not the user's own
// active one, and nothing is stored.
func (d *DB) PutSealedDoc(ctx context.Context, k SealedKey, base int64, next SealedDoc, now time.Time) (cur SealedDoc, stored bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		// The write itself names the revision, so that no read before it is trusted.
		var res sql.Result
		if base == 0 {
			res, err = tx.ExecContext(ctx, `INSERT INTO sealed_docs (tenant_id, user_id, doc, revision, sealed, updated_at)
				VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT (tenant_id, user_id, doc) DO NOTHING`,
				k.TenantID, k.UserID, k.Doc, next.Sealed, unix(now))
		} else {
			res, err = tx.ExecContext(ctx, `UPDATE sealed_docs SET revision = revision + 1, sealed = ?, updated_at = ?
				WHERE tenant_id = ? AND user_id = ? AND doc = ? AND revision = ?`,
				next.Sealed, unix(now), k.TenantID, k.UserID, k.Doc, base)
		}
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			cur, err = readSealed(ctx, tx, k)
			return err
		}
		if err := putWraps(ctx, tx, k, next.Wraps); err != nil {
			return err
		}
		next.Revision = base + 1
		cur, stored = next, true
		return nil
	})
	if err != nil {
		return SealedDoc{}, false, err
	}
	return cur, stored, nil
}

func putWraps(ctx context.Context, tx *sql.Tx, k SealedKey, wraps []SealedWrap) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM sealed_wraps WHERE tenant_id = ? AND user_id = ? AND doc = ?`,
		k.TenantID, k.UserID, k.Doc); err != nil {
		return err
	}
	for _, w := range wraps {
		res, err := tx.ExecContext(ctx, `INSERT INTO sealed_wraps (tenant_id, user_id, doc, machine_id, wrap)
			SELECT ?, ?, ?, id, ? FROM machines
			WHERE id = ? AND tenant_id = ? AND owner_user_id = ? AND status = 'active'`,
			k.TenantID, k.UserID, k.Doc, w.Wrap, w.MachineID, k.TenantID, k.UserID)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			if err == nil {
				err = ErrNotFound
			}
			return err
		}
	}
	return nil
}

// A removed machine's wraps go with it. The revision moves, so that a browser that read them before
// cannot write them back.
func dropWraps(ctx context.Context, tx *sql.Tx, machineID string, now time.Time) error {
	if _, err := tx.ExecContext(ctx, `UPDATE sealed_docs SET revision = revision + 1, updated_at = ?
		WHERE (tenant_id, user_id, doc) IN (SELECT tenant_id, user_id, doc FROM sealed_wraps WHERE machine_id = ?)`,
		unix(now), machineID); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `DELETE FROM sealed_wraps WHERE machine_id = ?`, machineID)
	return err
}
