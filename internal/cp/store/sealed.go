// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store

import (
	"bytes"
	"context"
	"database/sql"
	"time"
)

// Whose sealed documents. Every read and write names both.
type SealedOwner struct {
	TenantID string
	UserID   string
}

// Which key the documents are under. A new one takes a later generation.
type SealedKey struct {
	Generation uint32
	ID         [16]byte
}

// Bytes, to the control plane, that begin with the id of the key they are under. In a write,
// Revision is the one it was made against.
type SealedDoc struct {
	Revision int64
	Blob     []byte
}

// The key, wrapped for one machine.
type SealedWrap struct {
	MachineID string
	Wrap      []byte
}

// nil: not stored or, in a write, left as it is. Key and Wraps go with Names.
type Sealed struct {
	Key       SealedKey
	Names     *SealedDoc
	Workspace *SealedDoc
	Wraps     []SealedWrap
}

func (d *DB) Sealed(ctx context.Context, o SealedOwner) (Sealed, error) {
	return readSealed(ctx, d.db, o)
}

// One statement, so that all of it is of one moment. Active machines only: a control plane of the
// version before removes a machine and leaves its wrap.
func readSealed(ctx context.Context, q rowsQueryer, o SealedOwner) (Sealed, error) {
	rows, err := q.QueryContext(ctx, `SELECT 'key' AS what, '' AS machine, generation, key_id FROM sealed_keys
			WHERE tenant_id = ?1 AND user_id = ?2
		UNION ALL SELECT doc, '', revision, sealed FROM sealed_docs WHERE tenant_id = ?1 AND user_id = ?2
		UNION ALL SELECT 'wrap', w.machine_id, 0, w.wrap FROM sealed_wraps w JOIN machines m ON m.id = w.machine_id
			WHERE w.tenant_id = ?1 AND w.user_id = ?2 AND m.status = 'active'
		ORDER BY machine`, o.TenantID, o.UserID)
	if err != nil {
		return Sealed{}, err
	}
	defer rows.Close()
	var out Sealed
	for rows.Next() {
		var what, machine string
		var n int64
		var b []byte
		if err := rows.Scan(&what, &machine, &n, &b); err != nil {
			return Sealed{}, err
		}
		switch what {
		case "key":
			out.Key.Generation = uint32(n)
			copy(out.Key.ID[:], b)
		case "names":
			out.Names = &SealedDoc{Revision: n, Blob: b}
		case "workspace":
			out.Workspace = &SealedDoc{Revision: n, Blob: b}
		case "wrap":
			out.Wraps = append(out.Wraps, SealedWrap{MachineID: machine, Wrap: b})
		}
	}
	return out, rows.Err()
}

func (d *SealedDoc) revision() int64 {
	if d == nil {
		return 0
	}
	return d.Revision
}

// Whether next was made against cur, and leaves both documents under the one key that the wraps give.
func (next Sealed) follows(cur Sealed) bool {
	if next.Names != nil {
		if next.Names.Revision != cur.Names.revision() {
			return false
		}
		if cur.Names != nil && next.Key != cur.Key {
			if next.Key.Generation <= cur.Key.Generation || next.Key.ID == cur.Key.ID {
				return false
			}
			// A layout left under the key that goes could never be opened again.
			if cur.Workspace != nil && next.Workspace == nil {
				return false
			}
		}
		cur.Names, cur.Key = next.Names, next.Key
	}
	return next.Workspace == nil || next.Workspace.Revision == cur.Workspace.revision() && cur.Names != nil &&
		bytes.HasPrefix(next.Workspace.Blob, cur.Key.ID[:])
}

// PutSealed stores all of next or none of it. That it does not follow what is stored is not an
// error: stored is false. cur is what is stored after it either way. ErrNotFound: a wrap names a
// machine that is not the user's own active one.
func (d *DB) PutSealed(ctx context.Context, o SealedOwner, next Sealed, now time.Time) (cur Sealed, stored bool, err error) {
	// The transaction holds the write lock from its start, so what is read is still so when written.
	err = d.tx(ctx, func(tx *sql.Tx) error {
		if cur, err = readSealed(ctx, tx, o); err != nil {
			return err
		}
		if stored = next.follows(cur); !stored {
			return nil
		}
		if next.Names != nil {
			if err := putSealedKey(ctx, tx, o, next.Key, next.Wraps); err != nil {
				return err
			}
		}
		for doc, b := range map[string]*SealedDoc{"names": next.Names, "workspace": next.Workspace} {
			if b == nil {
				continue
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO sealed_docs (tenant_id, user_id, doc, revision, sealed, updated_at)
				VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT (tenant_id, user_id, doc) DO UPDATE SET
				revision = revision + 1, sealed = excluded.sealed, updated_at = excluded.updated_at`,
				o.TenantID, o.UserID, doc, b.Blob, unix(now)); err != nil {
				return err
			}
		}
		cur, err = readSealed(ctx, tx, o)
		return err
	})
	if err != nil {
		return Sealed{}, false, err
	}
	return cur, stored, nil
}

func putSealedKey(ctx context.Context, tx *sql.Tx, o SealedOwner, k SealedKey, wraps []SealedWrap) error {
	if _, err := tx.ExecContext(ctx, `INSERT INTO sealed_keys (tenant_id, user_id, generation, key_id) VALUES (?, ?, ?, ?)
		ON CONFLICT (tenant_id, user_id) DO UPDATE SET generation = excluded.generation, key_id = excluded.key_id`,
		o.TenantID, o.UserID, int64(k.Generation), k.ID[:]); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM sealed_wraps WHERE tenant_id = ? AND user_id = ?`, o.TenantID, o.UserID); err != nil {
		return err
	}
	for _, w := range wraps {
		res, err := tx.ExecContext(ctx, `INSERT INTO sealed_wraps (tenant_id, user_id, machine_id, wrap)
			SELECT ?, ?, id, ? FROM machines
			WHERE id = ? AND tenant_id = ? AND owner_user_id = ? AND status = 'active'`,
			o.TenantID, o.UserID, w.Wrap, w.MachineID, o.TenantID, o.UserID)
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

// A removed machine's wrap goes with it. The revision of the names moves, so that a browser that
// read the set before cannot write it back.
func dropWraps(ctx context.Context, tx *sql.Tx, machineID string, now time.Time) error {
	if _, err := tx.ExecContext(ctx, `UPDATE sealed_docs SET revision = revision + 1, updated_at = ?
		WHERE doc = 'names' AND (tenant_id, user_id) IN (SELECT tenant_id, user_id FROM sealed_wraps WHERE machine_id = ?)`,
		unix(now), machineID); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `DELETE FROM sealed_wraps WHERE machine_id = ?`, machineID)
	return err
}
