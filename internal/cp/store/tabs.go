// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
)

const (
	TabSignedOut  = "signed_out"
	TabExpired    = "expired"
	TabShareEnded = "share_ended"
	TabGone       = "gone"
	TabReplaced   = "replaced"
)

const TabsPerSession = 64

// So that a tab loaded later still learns why it ended.
const TabRetention = 30 * 24 * time.Hour

var ErrTabKeyKnown = errors.New("store: tab key already recorded")

type TabSession struct {
	ID         string
	ParentSID  string
	UserID     string
	MachineID  string
	ResourceID string
	ShareID    string
	Host       string
	JKT        string
	PublicKey  []byte
	Copy       string // off, ask or allow; always off with a share
	CreatedAt  time.Time
	LastUsedAt time.Time
	EndedAt    *time.Time
	EndReason  string
	RunHash    []byte
}

type TabState struct {
	TabSession
	Current        bool
	ParentRevoked  bool
	ParentShort    bool
	IdleExpiresAt  time.Time
	AbsoluteExpiry time.Time
	LastAuthAt     time.Time
	UserActive     bool
}

const tabCols = `t.id, t.parent_sid, t.user_id, t.machine_id, t.resource_id, t.share_id, t.host, t.jkt, t.public_key,
	t.copy, t.created_at, t.last_used_at, t.ended_at, t.end_reason, t.run_hash`

var tabColsBare = strings.ReplaceAll(tabCols, "t.", "")

func scanTab(sc interface{ Scan(...any) error }, extra ...any) (TabSession, error) {
	var t TabSession
	var share, reason sql.NullString
	var created, used int64
	var ended sql.NullInt64
	dest := append([]any{&t.ID, &t.ParentSID, &t.UserID, &t.MachineID, &t.ResourceID, &share, &t.Host, &t.JKT,
		&t.PublicKey, &t.Copy, &created, &used, &ended, &reason, &t.RunHash}, extra...)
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
	s.last_auth_at, u.status = 'active', s.short
	FROM tab_sessions t JOIN sessions s ON s.sid = t.parent_sid JOIN users u ON u.id = t.user_id `

func scanTabState(row *sql.Row) (TabState, error) {
	var st TabState
	var idle, abs, auth int64
	t, err := scanTab(row, &st.ParentRevoked, &idle, &abs, &auth, &st.UserActive, &st.ParentShort)
	if err != nil {
		return st, err
	}
	st.TabSession, st.IdleExpiresAt, st.AbsoluteExpiry, st.LastAuthAt = t, fromUnix(idle), fromUnix(abs), fromUnix(auth)
	return st, nil
}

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

func (d *DB) TabByID(ctx context.Context, id string) (TabState, error) {
	st, err := scanTabState(d.db.QueryRowContext(ctx, tabStateQuery+`WHERE t.id = ?`, id))
	st.Current = err == nil
	return st, err
}

// Every row at a host is for the same resource: the host is derived from user, machine and resource.
func (d *DB) TabResourceOfHost(ctx context.Context, host string) (string, error) {
	var r string
	err := d.db.QueryRowContext(ctx, `SELECT resource_id FROM tab_sessions WHERE host = ? LIMIT 1`, host).Scan(&r)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return r, err
}

// untrusts is the session's when the open began: an Untrust since then ended it.
// was: the key of the tab session that this sign-in already had at the host; empty where it had none.
func (d *DB) OpenTab(ctx context.Context, t TabSession, untrusts int64, now time.Time, e audit.Event) (out TabSession, was string, replaced []TabSession, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM tab_session_keys WHERE host = ? AND jkt = ?`,
			t.Host, t.JKT).Scan(&n); err != nil {
			return err
		}
		if n > 0 {
			return ErrTabKeyKnown
		}
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM sessions WHERE sid = ? AND revoked_at IS NULL AND untrusts = ?`,
			t.ParentSID, untrusts).Scan(&n); err != nil {
			return err
		}
		if n == 0 {
			return ErrNotFound
		}
		cur, err := scanTab(tx.QueryRowContext(ctx, `SELECT `+tabCols+` FROM tab_sessions t
			WHERE parent_sid = ? AND host = ? AND ended_at IS NULL`, t.ParentSID, t.Host))
		switch {
		case err == nil:
			was = cur.JKT
			if _, err := tx.ExecContext(ctx, `UPDATE tab_sessions SET jkt = ?, public_key = ?, copy = ?, share_id = ?,
				machine_id = ?, resource_id = ?, last_used_at = ?, run_hash = ? WHERE id = ?`,
				t.JKT, t.PublicKey, t.Copy, nullStr(t.ShareID), t.MachineID, t.ResourceID, unix(now), t.RunHash, cur.ID); err != nil {
				return err
			}
			t.ID, t.CreatedAt = cur.ID, cur.CreatedAt
		case errors.Is(err, ErrNotFound):
			t.CreatedAt = now
			if _, err := tx.ExecContext(ctx, `INSERT INTO tab_sessions (id, parent_sid, user_id, machine_id,
				resource_id, share_id, host, jkt, public_key, copy, created_at, last_used_at, run_hash)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, t.ID, t.ParentSID, t.UserID, t.MachineID, t.ResourceID,
				nullStr(t.ShareID), t.Host, t.JKT, t.PublicKey, t.Copy, unix(now), unix(now), t.RunHash); err != nil {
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
		if was == "" {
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
	return t, was, replaced, err
}

func (d *DB) TouchTab(ctx context.Context, id string, now time.Time) error {
	_, err := d.exec(ctx, `UPDATE tab_sessions SET last_used_at = ? WHERE id = ? AND ended_at IS NULL`,
		unix(now), id)
	return err
}

func (d *DB) EndTabs(ctx context.Context, ids []string, reason string, now time.Time) ([]TabSession, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	return d.endTabs(ctx, `id IN (`+placeholders(len(ids))+`)`, reason, now, anys(ids)...)
}

func (d *DB) EndTabsOfShares(ctx context.Context, shareIDs []string, now time.Time) ([]TabSession, error) {
	var out []TabSession
	for len(shareIDs) > 0 {
		n := min(len(shareIDs), MaxIDsPerCall) // within SQLite's variable limit
		ts, err := d.endTabs(ctx, `share_id IN (`+placeholders(n)+`)`, TabShareEnded, now,
			anys(shareIDs[:n])...)
		out = append(out, ts...)
		if err != nil {
			return out, err
		}
		shareIDs = shareIDs[n:]
	}
	return out, nil
}

func (d *DB) EndTabsOfMachine(ctx context.Context, machineID string, now time.Time) ([]TabSession, error) {
	return d.endTabs(ctx, `machine_id = ?`, TabGone, now, machineID)
}

func (d *DB) endTabs(ctx context.Context, where, reason string, now time.Time, args ...any) ([]TabSession, error) {
	var out []TabSession
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var err error
		out, err = d.endTabsWhere(ctx, tx, where, reason, now, args...)
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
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

// The reason is written in the transaction that revokes the parent, so a tab asking after it never
// reads another. A sign-out also rewrites earlier replaced or gone rows: the shell clears a frame's
// data only on signed_out.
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

func (d *DB) LowerTabCopy(ctx context.Context, parentSID, machineID, copy string, now time.Time) ([]string, error) {
	rank := map[string]int{"off": 0, "ask": 1, "allow": 2}
	r, ok := rank[copy]
	if !ok || copy == "allow" {
		return nil, errors.New("store: tab copy only lowers, to ask or off")
	}
	var out []string
	err := d.tx(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `UPDATE tab_sessions SET copy = ?
		WHERE parent_sid = ? AND machine_id = ? AND ended_at IS NULL AND share_id IS NULL
		AND (CASE copy WHEN 'allow' THEN 2 WHEN 'ask' THEN 1 ELSE 0 END) > ? RETURNING id`, copy, parentSID, machineID, r)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				return err
			}
			out = append(out, id)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) PruneTabs(ctx context.Context, before time.Time) (int64, error) {
	res, err := d.exec(ctx, `DELETE FROM tab_sessions WHERE ended_at IS NOT NULL AND ended_at < ?`, unix(before))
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
