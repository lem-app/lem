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

// nil: not stored or, in a write, left as it is. Key and Wraps go with Names. Replaced is the
// generations of the earlier keys that are kept.
type Sealed struct {
	Key       SealedKey
	Names     *SealedDoc
	Workspace *SealedDoc
	Wraps     []SealedWrap
	Replaced  []uint32
}

// How many replaced keys are kept with what is under them. One goes sooner once a browser has taken
// from it what it holds, or no machine is left that could open it.
const SealedReplacedMax = 3

func (d *DB) Sealed(ctx context.Context, o SealedOwner) (Sealed, error) {
	return readSealed(ctx, d.db, o, 0)
}

// ErrNotFound: no replaced key of that generation is kept for them.
func (d *DB) SealedReplaced(ctx context.Context, o SealedOwner, generation uint32) (Sealed, error) {
	if generation == 0 {
		return Sealed{}, ErrNotFound
	}
	s, err := readSealed(ctx, d.db, o, generation)
	if err == nil && s.Names == nil {
		err = ErrNotFound
	}
	return s, err
}

func (d *DB) DropSealedReplaced(ctx context.Context, o SealedOwner, generation uint32) error {
	res, err := d.db.ExecContext(ctx, `DELETE FROM sealed_keys
		WHERE tenant_id = ? AND user_id = ? AND generation = ? AND replaced_at IS NOT NULL`,
		o.TenantID, o.UserID, int64(generation))
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n == 0 {
		if err == nil {
			err = ErrNotFound
		}
		return err
	}
	return nil
}

// Generation 0 is the current key's. One statement, so that all of it is of one moment. Active
// machines only: a control plane of the version before removes a machine and leaves its wrap.
func readSealed(ctx context.Context, q rowsQueryer, o SealedOwner, generation uint32) (Sealed, error) {
	rows, err := q.QueryContext(ctx, `WITH k AS (SELECT generation, key_id FROM sealed_keys
			WHERE tenant_id = ?1 AND user_id = ?2
				AND CASE ?3 WHEN 0 THEN replaced_at IS NULL ELSE generation = ?3 AND replaced_at IS NOT NULL END)
		SELECT 'key' AS what, '' AS machine, generation AS n, key_id FROM k
		UNION ALL SELECT d.doc, '', d.revision, d.sealed FROM sealed_docs d JOIN k ON k.generation = d.generation
			WHERE d.tenant_id = ?1 AND d.user_id = ?2
		UNION ALL SELECT 'wrap', w.machine_id, 0, w.wrap FROM sealed_wraps w JOIN k ON k.generation = w.generation
			JOIN machines m ON m.id = w.machine_id
			WHERE w.tenant_id = ?1 AND w.user_id = ?2 AND m.status = 'active'
		UNION ALL SELECT 'replaced', '', generation, NULL FROM sealed_keys
			WHERE ?3 = 0 AND tenant_id = ?1 AND user_id = ?2 AND replaced_at IS NOT NULL
		ORDER BY machine, n`, o.TenantID, o.UserID, int64(generation))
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
		case "replaced":
			out.Replaced = append(out.Replaced, uint32(n))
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
		if cur, err = readSealed(ctx, tx, o, 0); err != nil {
			return err
		}
		if stored = next.follows(cur); !stored {
			return nil
		}
		key := cur.Key
		if next.Names != nil {
			if key = next.Key; key != cur.Key {
				if err := putSealedKey(ctx, tx, o, key, now); err != nil {
					return err
				}
			}
			if err := putWraps(ctx, tx, o, key, next.Wraps); err != nil {
				return err
			}
		}
		for doc, b := range map[string]*SealedDoc{"names": next.Names, "workspace": next.Workspace} {
			if b == nil {
				continue
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO sealed_docs (tenant_id, user_id, generation, doc, revision, sealed, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, user_id, generation, doc) DO UPDATE SET
				revision = excluded.revision, sealed = excluded.sealed, updated_at = excluded.updated_at`,
				o.TenantID, o.UserID, int64(key.Generation), doc, b.Revision+1, b.Blob, unix(now)); err != nil {
				return err
			}
		}
		cur, err = readSealed(ctx, tx, o, 0)
		return err
	})
	if err != nil {
		return Sealed{}, false, err
	}
	return cur, stored, nil
}

// The first key, or the one that replaces the current one, which is kept if a machine can open it.
func putSealedKey(ctx context.Context, tx *sql.Tx, o SealedOwner, k SealedKey, now time.Time) error {
	if _, err := tx.ExecContext(ctx, `UPDATE sealed_keys SET replaced_at = ?
		WHERE tenant_id = ? AND user_id = ? AND replaced_at IS NULL`, unix(now), o.TenantID, o.UserID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM sealed_keys AS k
		WHERE k.tenant_id = ?1 AND k.user_id = ?2 AND (k.generation NOT IN (SELECT generation FROM sealed_keys
				WHERE tenant_id = ?1 AND user_id = ?2 ORDER BY generation DESC LIMIT ?3)
			OR NOT EXISTS (SELECT 1 FROM sealed_wraps w JOIN machines m ON m.id = w.machine_id
				WHERE w.tenant_id = ?1 AND w.user_id = ?2 AND w.generation = k.generation AND m.status = 'active'))`,
		o.TenantID, o.UserID, SealedReplacedMax); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO sealed_keys (tenant_id, user_id, generation, key_id) VALUES (?, ?, ?, ?)`,
		o.TenantID, o.UserID, int64(k.Generation), k.ID[:])
	return err
}

func putWraps(ctx context.Context, tx *sql.Tx, o SealedOwner, k SealedKey, wraps []SealedWrap) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM sealed_wraps WHERE tenant_id = ? AND user_id = ? AND generation = ?`,
		o.TenantID, o.UserID, int64(k.Generation)); err != nil {
		return err
	}
	for _, w := range wraps {
		res, err := tx.ExecContext(ctx, `INSERT INTO sealed_wraps (tenant_id, user_id, generation, machine_id, wrap)
			SELECT ?, ?, ?, id, ? FROM machines
			WHERE id = ? AND tenant_id = ? AND owner_user_id = ? AND status = 'active'`,
			o.TenantID, o.UserID, int64(k.Generation), w.Wrap, w.MachineID, o.TenantID, o.UserID)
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

// A removed machine's wraps go with it, and a replaced key that no other machine opens. The revision
// of the names moves, so that a browser that read the set before cannot write it back.
func dropWraps(ctx context.Context, tx *sql.Tx, machineID string, now time.Time) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM sealed_keys AS k WHERE k.replaced_at IS NOT NULL
		AND EXISTS (SELECT 1 FROM sealed_wraps w WHERE w.tenant_id = k.tenant_id AND w.user_id = k.user_id
			AND w.generation = k.generation AND w.machine_id = ?1)
		AND NOT EXISTS (SELECT 1 FROM sealed_wraps w JOIN machines m ON m.id = w.machine_id
			WHERE w.tenant_id = k.tenant_id AND w.user_id = k.user_id
			AND w.generation = k.generation AND w.machine_id <> ?1 AND m.status = 'active')`, machineID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE sealed_docs SET revision = revision + 1, updated_at = ?
		WHERE doc = 'names' AND (tenant_id, user_id, generation) IN
			(SELECT tenant_id, user_id, generation FROM sealed_wraps WHERE machine_id = ?)`,
		unix(now), machineID); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `DELETE FROM sealed_wraps WHERE machine_id = ?`, machineID)
	return err
}
