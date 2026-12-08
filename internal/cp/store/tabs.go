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
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
)

// Tab sessions (ADR-0014 §5.1): a resource open in its own tab, bounded by
// its parent sign-in session. The row holds no secret.

// Why a tab session ended (end_reason).
const (
	TabSignedOut  = "signed_out"
	TabExpired    = "expired"
	TabShareEnded = "share_ended"
	TabGone       = "gone"
	TabReplaced   = "replaced"
)

// TabsPerSession is how many live tab sessions one parent session holds: a
// newer one past it ends the oldest, replaced (§5.1).
const TabsPerSession = 64

// TabRetention is how long an ended row is kept, so that a tab loaded later
// still learns why it ended (§5.1, §8).
const TabRetention = 30 * 24 * time.Hour

// ErrTabKeyKnown is OpenTab's refusal of a key some row at the host already
// holds or held: every open makes a new key.
var ErrTabKeyKnown = errors.New("store: tab key already recorded")

// TabSession is one tab session.
type TabSession struct {
	ID         string
	ParentSID  string
	UserID     string
	MachineID  string
	ResourceID string
	ShareID    string // a guest's; "" for the owner's own resource
	Host       string // t<core>.<suffix>, lower case, no port
	JKT        string // the current key's thumbprint
	PublicKey  []byte // the current key, 0x04 || X || Y
	Copy       string // off, ask or allow; always off with a share
	CreatedAt  time.Time
	LastUsedAt time.Time
	EndedAt    *time.Time
	EndReason  string
}

// TabState is a tab session with its parent session and user, read in one
// statement: what every token, tab API call and lease extension checks.
type TabState struct {
	TabSession
	// Current reports whether the key it was looked up by is the row's
	// current one (TabByKey); true for TabByID.
	Current bool
	// The parent session: revoked, and its two expiries.
	ParentRevoked  bool
	IdleExpiresAt  time.Time
	AbsoluteExpiry time.Time
	LastAuthAt     time.Time
	UserActive     bool
}

const tabCols = `t.id, t.parent_sid, t.user_id, t.machine_id, t.resource_id, t.share_id, t.host, t.jkt, t.public_key,
	t.copy, t.created_at, t.last_used_at, t.ended_at, t.end_reason`

var tabColsBare = strings.ReplaceAll(tabCols, "t.", "")

func scanTab(sc interface{ Scan(...any) error }, extra ...any) (TabSession, error) {
	var t TabSession
	var share, reason sql.NullString
	var created, used int64
	var ended sql.NullInt64
	dest := append([]any{&t.ID, &t.ParentSID, &t.UserID, &t.MachineID, &t.ResourceID, &share, &t.Host, &t.JKT,
		&t.PublicKey, &t.Copy, &created, &used, &ended, &reason}, extra...)
	if err := sc.Scan(dest...); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return t, ErrNotFound
		}
		return t, err
	}
	t.ShareID, t.EndReason = share.String, reason.String
	t.CreatedAt, t.LastUsedAt, t.EndedAt = fromUnix(created), fromUnix(used), nullUnix(ended)
	return t, nil
}

const tabStateQuery = `SELECT ` + tabCols + `, s.revoked_at IS NOT NULL, s.idle_expires_at, s.absolute_expires_at,
	s.last_auth_at, u.status = 'active'
	FROM tab_sessions t JOIN sessions s ON s.sid = t.parent_sid JOIN users u ON u.id = t.user_id `

func scanTabState(row *sql.Row) (TabState, error) {
	var st TabState
	var idle, abs, auth int64
	t, err := scanTab(row, &st.ParentRevoked, &idle, &abs, &auth, &st.UserActive)
	if err != nil {
		return st, err
	}
	st.TabSession, st.IdleExpiresAt, st.AbsoluteExpiry, st.LastAuthAt = t, fromUnix(idle), fromUnix(abs), fromUnix(auth)
	return st, nil
}

// TabByKey returns the tab session at host whose current or an earlier key
// is jkt (Current says which), with its parent and user in the same read,
// and that key's public key. ErrNotFound: no row has held it.
func (d *DB) TabByKey(ctx context.Context, host, jkt string) (TabState, []byte, error) {
	var pub []byte
	var id string
	err := d.db.QueryRowContext(ctx, `SELECT tab_session_id, public_key FROM tab_session_keys WHERE host = ? AND jkt = ?`,
		host, jkt).Scan(&id, &pub)
	if errors.Is(err, sql.ErrNoRows) {
		return TabState{}, nil, ErrNotFound
	}
	if err != nil {
		return TabState{}, nil, err
	}
	st, err := scanTabState(d.db.QueryRowContext(ctx, tabStateQuery+`WHERE t.id = ? AND t.host = ?`, id, host))
	if err != nil {
		return TabState{}, nil, err
	}
	st.Current = st.JKT == jkt
	return st, pub, nil
}

// TabByID returns a tab session with its parent and user, read together.
func (d *DB) TabByID(ctx context.Context, id string) (TabState, error) {
	st, err := scanTabState(d.db.QueryRowContext(ctx, tabStateQuery+`WHERE t.id = ?`, id))
	st.Current = err == nil
	return st, err
}

// TabResourceOfHost returns the resource some tab session at host is for
// (every row at a host is for the same one: the host is derived from the
// user, machine and resource), for the shell's frame-src; ErrNotFound when
// none is.
func (d *DB) TabResourceOfHost(ctx context.Context, host string) (string, error) {
	var r string
	err := d.db.QueryRowContext(ctx, `SELECT resource_id FROM tab_sessions WHERE host = ? LIMIT 1`, host).Scan(&r)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return r, err
}

// OpenTab is a successful exchange (ADR-0014 §4.2 step 6), in one
// transaction with its audit event e (tab.opened): the parent session's
// live tab session at t.Host is re-keyed to t's key (rekeyed true, its
// copy mode and share taken from t), or a new one is created; past
// TabsPerSession the parent's oldest live rows end, replaced, and are
// returned. A key some row at the host already holds or held is
// ErrTabKeyKnown. The parent session must not be revoked (ErrNotFound).
func (d *DB) OpenTab(ctx context.Context, t TabSession, now time.Time, e audit.Event) (out TabSession, rekeyed bool, replaced []TabSession, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM tab_session_keys WHERE host = ? AND jkt = ?`,
			t.Host, t.JKT).Scan(&n); err != nil {
			return err
		}
		if n > 0 {
			return ErrTabKeyKnown
		}
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM sessions WHERE sid = ? AND revoked_at IS NULL`,
			t.ParentSID).Scan(&n); err != nil {
			return err
		}
		if n == 0 {
			return ErrNotFound
		}
		cur, err := scanTab(tx.QueryRowContext(ctx, `SELECT `+tabCols+` FROM tab_sessions t
			WHERE parent_sid = ? AND host = ? AND ended_at IS NULL`, t.ParentSID, t.Host))
		switch {
		case err == nil:
			rekeyed = true
			if _, err := tx.ExecContext(ctx, `UPDATE tab_sessions SET jkt = ?, public_key = ?, copy = ?, share_id = ?,
				machine_id = ?, resource_id = ?, last_used_at = ? WHERE id = ?`,
				t.JKT, t.PublicKey, t.Copy, nullStr(t.ShareID), t.MachineID, t.ResourceID, unix(now), cur.ID); err != nil {
				return err
			}
			t.ID, t.CreatedAt = cur.ID, cur.CreatedAt
		case errors.Is(err, ErrNotFound):
			t.CreatedAt = now
			if _, err := tx.ExecContext(ctx, `INSERT INTO tab_sessions (id, parent_sid, user_id, machine_id,
				resource_id, share_id, host, jkt, public_key, copy, created_at, last_used_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, t.ID, t.ParentSID, t.UserID, t.MachineID, t.ResourceID,
				nullStr(t.ShareID), t.Host, t.JKT, t.PublicKey, t.Copy, unix(now), unix(now)); err != nil {
				return err
			}
		default:
			return err
		}
		t.LastUsedAt = now
		if _, err := tx.ExecContext(ctx, `INSERT INTO tab_session_keys (host, jkt, tab_session_id, public_key, added_at)
			VALUES (?, ?, ?, ?, ?)`, t.Host, t.JKT, t.ID, t.PublicKey, unix(now)); err != nil {
			return err
		}
		if !rekeyed {
			rows, err := tx.QueryContext(ctx, `SELECT `+tabCols+` FROM tab_sessions t
				WHERE parent_sid = ? AND ended_at IS NULL ORDER BY last_used_at, rowid`, t.ParentSID)
			if err != nil {
				return err
			}
			var live []TabSession
			for rows.Next() {
				x, err := scanTab(rows)
				if err != nil {
					rows.Close()
					return err
				}
				live = append(live, x)
			}
			if err := rows.Close(); err != nil {
				return err
			}
			for i := 0; i < len(live)-TabsPerSession; i++ {
				if _, err := tx.ExecContext(ctx, `UPDATE tab_sessions SET ended_at = ?, end_reason = ? WHERE id = ?`,
					unix(now), TabReplaced, live[i].ID); err != nil {
					return err
				}
				replaced = append(replaced, live[i])
			}
		}
		return insertAudit(ctx, tx, now, e)
	})
	return t, rekeyed, replaced, err
}

// TouchTab records a tab session's use (a read token issued).
func (d *DB) TouchTab(ctx context.Context, id string, now time.Time) error {
	_, err := d.db.ExecContext(ctx, `UPDATE tab_sessions SET last_used_at = ? WHERE id = ? AND ended_at IS NULL`,
		unix(now), id)
	return err
}

// EndTabs ends the live tab sessions among ids for reason and returns those
// it ended.
func (d *DB) EndTabs(ctx context.Context, ids []string, reason string, now time.Time) ([]TabSession, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	return d.endTabsWhere(ctx, d.db, `id IN (`+placeholders(len(ids))+`)`, reason, now, anys(ids)...)
}

// EndTabsOfShares ends the live tab sessions under these shares
// (share_ended) and returns them.
func (d *DB) EndTabsOfShares(ctx context.Context, shareIDs []string, now time.Time) ([]TabSession, error) {
	var out []TabSession
	for len(shareIDs) > 0 {
		n := min(len(shareIDs), MaxIDsPerCall) // within SQLite's variable limit
		ts, err := d.endTabsWhere(ctx, d.db, `share_id IN (`+placeholders(n)+`)`, TabShareEnded, now,
			anys(shareIDs[:n])...)
		out = append(out, ts...)
		if err != nil {
			return out, err
		}
		shareIDs = shareIDs[n:]
	}
	return out, nil
}

// EndTabsOfMachine ends the live tab sessions of a machine (gone): it was
// removed.
func (d *DB) EndTabsOfMachine(ctx context.Context, machineID string, now time.Time) ([]TabSession, error) {
	return d.endTabsWhere(ctx, d.db, `machine_id = ?`, TabGone, now, machineID)
}

type queryExecer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

func (d *DB) endTabsWhere(ctx context.Context, q queryExecer, where, reason string, now time.Time, args ...any) ([]TabSession, error) {
	rows, err := q.QueryContext(ctx, `UPDATE tab_sessions SET ended_at = ?, end_reason = ?
		WHERE ended_at IS NULL AND `+where+` RETURNING `+tabColsBare, append([]any{unix(now), reason}, args...)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []TabSession
	for rows.Next() {
		t, err := scanTab(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// endTabsOfSessions ends, inside a session revocation's transaction, the
// live tab sessions of each parent sid, for its reason (ADR-0014 §5.3: the
// reason is written in the transaction that revokes the parent, so a tab
// that asks after it never reads another).
//
// A sign-out also rewrites the parent's rows that ended earlier as
// replaced or gone, keeping their ended_at: the shell clears a frame's
// data on signed_out (§8), and only the control plane knows that a tab
// ended for another reason has since lost its sign-in. A tab that ended
// with its share (share_ended) is already cleared; one that expired was
// never signed out.
func endTabsOfSessions(ctx context.Context, tx *sql.Tx, now time.Time, reasons map[string]string) error {
	for sid, reason := range reasons {
		if _, err := tx.ExecContext(ctx, `UPDATE tab_sessions SET ended_at = ?, end_reason = ?
			WHERE parent_sid = ? AND ended_at IS NULL`, unix(now), reason, sid); err != nil {
			return err
		}
		if reason != TabSignedOut {
			continue
		}
		// The reasons are literals so that tab_sessions_parent_ended serves.
		if _, err := tx.ExecContext(ctx, `UPDATE tab_sessions SET end_reason = ?
			WHERE parent_sid = ? AND end_reason IN ('replaced', 'gone')`, TabSignedOut, sid); err != nil {
			return err
		}
	}
	return nil
}

// LowerTabCopy lowers to copy the program-copy mode of the parent session's
// live owner tab sessions for the machine whose mode is higher (ADR-0014
// §9; never raises) and returns the IDs it changed.
func (d *DB) LowerTabCopy(ctx context.Context, parentSID, machineID, copy string, now time.Time) ([]string, error) {
	rank := map[string]int{"off": 0, "ask": 1, "allow": 2}
	r, ok := rank[copy]
	if !ok || copy == "allow" {
		return nil, errors.New("store: tab copy only lowers, to ask or off")
	}
	rows, err := d.db.QueryContext(ctx, `UPDATE tab_sessions SET copy = ?
		WHERE parent_sid = ? AND machine_id = ? AND ended_at IS NULL AND share_id IS NULL
		AND (CASE copy WHEN 'allow' THEN 2 WHEN 'ask' THEN 1 ELSE 0 END) > ? RETURNING id`, copy, parentSID, machineID, r)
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

// PruneTabs deletes tab sessions that ended before before, with every key
// they held, and returns how many went.
func (d *DB) PruneTabs(ctx context.Context, before time.Time) (int64, error) {
	res, err := d.db.ExecContext(ctx, `DELETE FROM tab_sessions WHERE ended_at IS NOT NULL AND ended_at < ?`, unix(before))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func placeholders(n int) string { return strings.TrimSuffix(strings.Repeat("?,", n), ",") }

func anys(ss []string) []any {
	out := make([]any, len(ss))
	for i, s := range ss {
		out[i] = s
	}
	return out
}
