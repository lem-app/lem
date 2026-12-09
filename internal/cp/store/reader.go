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
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/adminview"
	"github.com/lem-app/lem/internal/protocol"
)

// Reader is the admin dashboard's view of the database (ADR-0012 §3): a
// second handle on the same file, opened read-only by SQLite (mode=ro) with
// query_only set on every connection, so that no statement through it can
// write, whatever a caller passes. Its methods are queries; each is bounded
// (row caps, an offset cap, at most MaxEventScan audit rows counted) and
// runs under the caller's context, whose deadline interrupts it.
type Reader struct {
	db   *sql.DB
	path string
}

// Bounds of the admin queries (ADR-0012 §5).
const (
	// MaxEventScan is the most audit rows one count reads: the newest.
	MaxEventScan = 100_000
	// MaxPage is the most rows a list returns; MaxOffset the deepest page.
	MaxPage   = 100
	MaxOffset = 10_000
	// readerConns is the reader's pool: the admin pages hold at most this
	// many read transactions at a time.
	readerConns = 2
)

// OpenReader opens the database at path read-only. It never creates or
// migrates: the server's Open has done that, and a schema other than this
// binary's is refused.
func OpenReader(ctx context.Context, path string) (*Reader, error) {
	if !filepath.IsAbs(path) {
		return nil, fmt.Errorf("store: path %q is not absolute", path)
	}
	q := url.Values{}
	q.Set("mode", "ro")
	q.Add("_pragma", "query_only(1)")
	q.Add("_pragma", "busy_timeout(2000)")
	dsn := (&url.URL{Scheme: "file", Path: path, RawQuery: q.Encode()}).String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("store: open %s read-only: %w", path, err)
	}
	db.SetMaxOpenConns(readerConns)
	db.SetMaxIdleConns(readerConns)
	r := &Reader{db: db, path: path}
	var v sql.NullInt64
	if err := db.QueryRowContext(ctx, `SELECT max(version) FROM schema_migrations`).Scan(&v); err != nil {
		db.Close()
		return nil, fmt.Errorf("store: open %s read-only: %w", path, err)
	}
	if int(v.Int64) != len(migrations) {
		db.Close()
		return nil, fmt.Errorf("store: read-only handle: schema version %d, this binary's is %d", v.Int64, len(migrations))
	}
	return r, nil
}

// Close closes the handle.
func (r *Reader) Close() error { return r.db.Close() }

func clampPage(offset, limit int) (int, int) {
	if limit < 1 || limit > MaxPage {
		limit = min(max(limit, 1), MaxPage)
	}
	return min(max(offset, 0), MaxOffset), limit
}

func msNull(n sql.NullInt64) *adminview.Ms {
	if !n.Valid {
		return nil
	}
	m := n.Int64 * 1000
	return &m
}

func ms(s int64) adminview.Ms { return s * 1000 }

func dir(desc bool) string {
	if desc {
		return "DESC"
	}
	return "ASC"
}

// recentEvents is the newest MaxEventScan audit rows: what every count over
// the audit table reads from.
const recentEvents = `(SELECT * FROM audit_events ORDER BY id DESC LIMIT 100000)`

// auditViewCols are an audit row's columns, the row as a, with its actor's
// email (au, the users row) and its machine's name now (am, the machines
// row): auditViewJoins.
const auditViewCols = `a.id, a.at, a.type, coalesce(a.actor_user_id,''), coalesce(au.email,''), coalesce(a.tenant_id,''),
	coalesce(a.machine_id,''), coalesce(am.alias,''), coalesce(a.enrollment_id,''), coalesce(a.session_sid,''), coalesce(a.kid,''),
	coalesce(a.allowlist_id,''), coalesce(a.client_ip,''), coalesce(a.reason,''), coalesce(a.alias,''), coalesce(a.previous_alias,'')`

// auditViewJoins join an audit row (a) to its actor and its machine, either
// absent when deleted or never set.
const auditViewJoins = ` LEFT JOIN users au ON au.id = a.actor_user_id LEFT JOIN machines am ON am.id = a.machine_id`

func scanEvents(rows *sql.Rows) ([]adminview.AuditEvent, error) {
	defer rows.Close()
	out := []adminview.AuditEvent{}
	for rows.Next() {
		var e adminview.AuditEvent
		var at int64
		if err := rows.Scan(&e.ID, &at, &e.Type, &e.ActorUserID, &e.ActorEmail, &e.TenantID, &e.MachineID, &e.MachineName,
			&e.EnrollmentID, &e.SessionSID, &e.KID, &e.EntryID, &e.Client, &e.Reason, &e.Alias, &e.PreviousAlias); err != nil {
			return nil, err
		}
		e.AtMs = ms(at)
		out = append(out, e)
	}
	return out, rows.Err()
}

// ---- overview ---------------------------------------------------------------

// Overview reads the counts of the Overview page: totals now, events since,
// 30 days by day, and relay usage in month against the plan's allowances.
func (r *Reader) Overview(ctx context.Context, now, since time.Time, month string, allowance adminview.Allowances) (adminview.Overview, error) {
	var o adminview.Overview
	if err := r.db.QueryRowContext(ctx, `SELECT count(*), coalesce(sum(status = 'active'),0), coalesce(sum(status = 'disabled'),0),
		coalesce(sum(created_at >= ?),0) FROM users`, unix(since)).Scan(&o.UsersTotal, &o.UsersActive, &o.UsersDisabled, &o.UsersNew); err != nil {
		return o, err
	}
	if err := r.db.QueryRowContext(ctx, `SELECT count(DISTINCT user_id) FROM sessions WHERE created_at >= ?`,
		unix(since)).Scan(&o.UsersSignedIn); err != nil {
		return o, err
	}
	if err := r.db.QueryRowContext(ctx, `SELECT coalesce(sum(status = 'active'),0), coalesce(sum(status = 'revoked'),0),
		coalesce(sum(enrolled_at >= ?),0) FROM machines`, unix(since)).Scan(&o.MachinesActive, &o.MachinesRemoved, &o.MachinesEnrolled); err != nil {
		return o, err
	}
	var err error
	if o.Versions, err = r.Versions(ctx); err != nil {
		return o, err
	}
	if err := r.db.QueryRowContext(ctx, `SELECT count(*), coalesce(sum(coalesce(last_poll_at, created_at) < ? - 3 * poll_interval),0)
		FROM enrollments WHERE status = 'pending' AND expires_at > ?`, unix(now), unix(now)).Scan(&o.EnrollmentsPending, &o.EnrollmentsNotPolling); err != nil {
		return o, err
	}
	if err := r.db.QueryRowContext(ctx, `SELECT count(*) FROM allowlist WHERE email IS NOT NULL AND subject IS NULL AND created_at < ?`,
		unix(now.Add(-7*24*time.Hour))).Scan(&o.InvitedNotSignedIn); err != nil {
		return o, err
	}
	// Event counts in the window, over the newest MaxEventScan rows.
	o.EventCounts = map[string]int{}
	rows, err := r.db.QueryContext(ctx, `SELECT type, count(*) FROM `+recentEvents+` WHERE at >= ? GROUP BY type`, unix(since))
	if err != nil {
		return o, err
	}
	for rows.Next() {
		var t string
		var n int
		if err := rows.Scan(&t, &n); err != nil {
			rows.Close()
			return o, err
		}
		o.EventCounts[t] = n
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return o, err
	}
	daysFrom := now.UTC().Truncate(24*time.Hour).AddDate(0, 0, -29)
	var scanned int
	var oldest sql.NullInt64
	if err := r.db.QueryRowContext(ctx, `SELECT count(*), min(at) FROM `+recentEvents).Scan(&scanned, &oldest); err != nil {
		return o, err
	}
	horizon := min(unix(since), unix(daysFrom))
	o.Truncated = scanned >= MaxEventScan && oldest.Valid && oldest.Int64 > horizon
	days := map[string]*adminview.Daily{}
	for i := 0; i < 30; i++ {
		d := daysFrom.AddDate(0, 0, i).Format("2006-01-02")
		o.Daily = append(o.Daily, adminview.Daily{Day: d})
	}
	for i := range o.Daily {
		days[o.Daily[i].Day] = &o.Daily[i]
	}
	for _, q := range []struct {
		sql string
		set func(*adminview.Daily, int)
	}{
		{`SELECT date(created_at, 'unixepoch'), count(*) FROM users WHERE created_at >= ? GROUP BY 1`,
			func(d *adminview.Daily, n int) { d.NewUsers = n }},
		{`SELECT date(enrolled_at, 'unixepoch'), count(*) FROM machines WHERE enrolled_at >= ? GROUP BY 1`,
			func(d *adminview.Daily, n int) { d.MachinesEnrolled = n }},
		{`SELECT date(at, 'unixepoch'), count(*) FROM ` + recentEvents + ` WHERE type = 'session.created' AND at >= ? GROUP BY 1`,
			func(d *adminview.Daily, n int) { d.SignIns = n }},
	} {
		rows, err := r.db.QueryContext(ctx, q.sql, unix(daysFrom))
		if err != nil {
			return o, err
		}
		for rows.Next() {
			var day string
			var n int
			if err := rows.Scan(&day, &n); err != nil {
				rows.Close()
				return o, err
			}
			if d := days[day]; d != nil {
				q.set(d, n)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return o, err
		}
	}
	if err := r.db.QueryRowContext(ctx, `SELECT coalesce(sum(bytes),0), `+relayOverNear+` FROM `+relayAllowed,
		allowance.Own, month, allowance.Shared).Scan(&o.RelayMonth, &o.RelayOver, &o.RelayNear); err != nil {
		return o, err
	}
	if err := r.db.QueryRowContext(ctx, `SELECT count(*), coalesce(sum(created_at >= ?),0) FROM reports`, unix(since)).
		Scan(&o.ReportsTotal, &o.ReportsInWindow); err != nil {
		return o, err
	}
	return o, nil
}

// Versions counts the active machines by engine version, most first.
func (r *Reader) Versions(ctx context.Context) ([]adminview.VersionCount, error) {
	rows, err := r.db.QueryContext(ctx, `SELECT engine_version, count(*) FROM machines WHERE status = 'active'
		GROUP BY engine_version ORDER BY 2 DESC, 1 LIMIT 50`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []adminview.VersionCount{}
	for rows.Next() {
		var v adminview.VersionCount
		if err := rows.Scan(&v.Version, &v.Count); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// ---- users ------------------------------------------------------------------

// Users lists users (with their email, never their name) and counts those q
// selects. q.Email matches a part of the address, case-insensitively.
func (r *Reader) Users(ctx context.Context, q adminview.UserQuery) ([]adminview.UserRow, int, error) {
	q.Offset, q.Limit = clampPage(q.Offset, q.Limit)
	where := ` FROM users u WHERE (?1 = '' OR substr(u.id, 1, length(?1)) = ?1) AND (?2 = '' OR u.status = ?2)
		AND (?3 = '' OR instr(lower(u.email), ?3) > 0)`
	args := []any{q.IDPrefix, q.Status, q.Email}
	var total int
	if err := r.db.QueryRowContext(ctx, `SELECT count(*)`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	order := map[string]string{"created": "u.created_at", "last_seen": "last_seen", "relay": "relay", "email": "lower(u.email)"}[q.Sort]
	if order == "" {
		order = "u.created_at"
	}
	now := unix(q.Now)
	rows, err := r.db.QueryContext(ctx, `SELECT u.id, u.email, u.issuer, u.status, u.plan, u.created_at,
		(SELECT max(s.last_seen_at) FROM sessions s WHERE s.user_id = u.id) AS last_seen,
		(SELECT count(*) FROM machines m WHERE m.owner_user_id = u.id AND m.status = 'active'),
		(SELECT count(*) FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.idle_expires_at > ?4
			AND s.absolute_expires_at > ?4),
		coalesce((SELECT sum(bytes) FROM relay_usage ru WHERE ru.user_id = u.id AND ru.month = ?5), 0) AS relay`+where+
		` ORDER BY `+order+` `+dir(q.Desc)+` NULLS LAST, u.id `+dir(q.Desc)+` LIMIT ?6 OFFSET ?7`,
		append(args, now, q.Month, q.Limit, q.Offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []adminview.UserRow{}
	for rows.Next() {
		var u adminview.UserRow
		var created int64
		var seen sql.NullInt64
		if err := rows.Scan(&u.ID, &u.Email, &u.Issuer, &u.Status, &u.Plan, &created, &seen, &u.Machines, &u.SessionsLive,
			&u.RelayMonthBytes); err != nil {
			return nil, 0, err
		}
		u.CreatedMs, u.LastSeenMs = ms(created), msNull(seen)
		out = append(out, u)
	}
	return out, total, rows.Err()
}

// User reads the User page. ErrNotFound for an unknown id.
func (r *Reader) User(ctx context.Context, id string, now time.Time) (adminview.UserDetail, error) {
	var d adminview.UserDetail
	u := &d.User
	var created int64
	err := r.db.QueryRowContext(ctx, `SELECT u.id, u.issuer, u.subject, u.email, u.email_verified, u.display_name, u.status, u.plan,
		u.created_at, coalesce((SELECT t.id FROM tenants t WHERE t.personal_of = u.id), '') FROM users u WHERE u.id = ?`, id).
		Scan(&u.ID, &u.Issuer, &u.Subject, &u.Email, &u.EmailVerified, &u.DisplayName, &u.Status, &u.Plan, &created, &u.TenantID)
	if errors.Is(err, sql.ErrNoRows) {
		return d, ErrNotFound
	}
	if err != nil {
		return d, err
	}
	u.CreatedMs = ms(created)
	rows, err := r.db.QueryContext(ctx, `SELECT key, value, set_at, note FROM entitlement_overrides WHERE user_id = ?
		ORDER BY key LIMIT 100`, id)
	if err != nil {
		return d, err
	}
	d.Overrides = []adminview.Override{}
	for rows.Next() {
		var o adminview.Override
		if err := rows.Scan(&o.Key, &o.Value, &o.SetAt, &o.Note); err != nil {
			rows.Close()
			return d, err
		}
		d.Overrides = append(d.Overrides, o)
	}
	rows.Close()

	rows, err = r.db.QueryContext(ctx, `SELECT id, email IS NOT NULL, created_at, bound_at FROM allowlist
		WHERE issuer = ? AND subject = ? ORDER BY created_at LIMIT 20`, u.Issuer, u.Subject)
	if err != nil {
		return d, err
	}
	d.Entries = []adminview.AllowEntryOfUser{}
	for rows.Next() {
		var e adminview.AllowEntryOfUser
		var email bool
		var c int64
		var b sql.NullInt64
		if err := rows.Scan(&e.ID, &email, &c, &b); err != nil {
			rows.Close()
			return d, err
		}
		e.Kind = "subject"
		if email {
			e.Kind = "email"
		}
		e.CreatedMs, e.BoundMs = ms(c), msNull(b)
		d.Entries = append(d.Entries, e)
	}
	rows.Close()

	rows, err = r.db.QueryContext(ctx, `SELECT sid, created_at, last_seen_at, last_auth_at, idle_expires_at, absolute_expires_at,
		revoked_at, created_network, created_agent FROM sessions WHERE user_id = ? ORDER BY created_at DESC, sid LIMIT 20`, id)
	if err != nil {
		return d, err
	}
	d.Sessions = []adminview.SessionRow{}
	for rows.Next() {
		var s adminview.SessionRow
		var c, seen, auth, idle, abs int64
		var rev sql.NullInt64
		if err := rows.Scan(&s.SID, &c, &seen, &auth, &idle, &abs, &rev, &s.Network, &s.Browser); err != nil {
			rows.Close()
			return d, err
		}
		s.CreatedMs, s.LastSeenMs, s.LastAuthMs, s.IdleExpiresMs, s.AbsoluteExpiresMs = ms(c), ms(seen), ms(auth), ms(idle), ms(abs)
		s.RevokedMs = msNull(rev)
		s.Live = !rev.Valid && idle > unix(now) && abs > unix(now)
		d.Sessions = append(d.Sessions, s)
	}
	rows.Close()

	rows, err = r.db.QueryContext(ctx, `SELECT id, alias, status, engine_version, enrolled_at, last_seen_at FROM machines
		WHERE owner_user_id = ? ORDER BY status, enrolled_at DESC LIMIT 200`, id)
	if err != nil {
		return d, err
	}
	d.Machines = []adminview.UserMachine{}
	for rows.Next() {
		var m adminview.UserMachine
		var e int64
		var seen sql.NullInt64
		if err := rows.Scan(&m.ID, &m.Alias, &m.Status, &m.EngineVersion, &e, &seen); err != nil {
			rows.Close()
			return d, err
		}
		m.EnrolledMs, m.LastSeenMs = ms(e), msNull(seen)
		d.Machines = append(d.Machines, m)
	}
	rows.Close()

	rows, err = r.db.QueryContext(ctx, `SELECT month, coalesce(sum(CASE pool WHEN 'own' THEN bytes END), 0),
		coalesce(sum(CASE pool WHEN 'shared' THEN bytes END), 0) FROM relay_usage WHERE user_id = ?
		GROUP BY month ORDER BY month DESC LIMIT 12`, id)
	if err != nil {
		return d, err
	}
	d.Relay = []adminview.MonthBytes{}
	for rows.Next() {
		var m adminview.MonthBytes
		if err := rows.Scan(&m.Month, &m.Bytes, &m.SharedBytes); err != nil {
			rows.Close()
			return d, err
		}
		d.Relay = append(d.Relay, m)
	}
	rows.Close()

	var rev, upd int64
	switch err := r.db.QueryRowContext(ctx, `SELECT revision, updated_at FROM workspaces WHERE user_id = ?`, id).Scan(&rev, &upd); {
	case err == nil:
		d.Workspace = &adminview.Workspace{Revision: rev, UpdatedMs: ms(upd)}
	case !errors.Is(err, sql.ErrNoRows):
		return d, err
	}

	d.Events, err = r.events(ctx, `a.actor_user_id = ?1 OR (?2 != '' AND a.tenant_id = ?2)`, id, u.TenantID)
	return d, err
}

// events is the newest 50 of the newest MaxEventScan audit rows matching
// cond (on the row as a), every field shown (a detail page).
func (r *Reader) events(ctx context.Context, cond string, args ...any) ([]adminview.AuditEvent, error) {
	// The 50 first, then their actors and machines: the joins read 50 rows.
	rows, err := r.db.QueryContext(ctx, `SELECT `+auditViewCols+` FROM (SELECT a.* FROM `+recentEvents+` a WHERE `+cond+
		` ORDER BY a.id DESC LIMIT 50) a`+auditViewJoins+` ORDER BY a.id DESC`, args...)
	if err != nil {
		return nil, err
	}
	return scanEvents(rows)
}

// ---- machines ---------------------------------------------------------------

// Machines lists machines, each with its name and its owner's email, and
// counts those q selects. q.Search matches a part of the name or of the
// owner's email, case-insensitively.
func (r *Reader) Machines(ctx context.Context, q adminview.MachineQuery) ([]adminview.MachineRow, int, error) {
	q.Offset, q.Limit = clampPage(q.Offset, q.Limit)
	online := "[]"
	if q.Online != nil {
		b, _ := json.Marshal(q.OnlineIs) // strings: cannot fail
		online = string(b)
	}
	wantOnline := -1
	if q.Online != nil {
		wantOnline = 0
		if *q.Online {
			wantOnline = 1
		}
	}
	where := ` FROM machines m LEFT JOIN users u ON u.id = m.owner_user_id
		WHERE (?1 = '' OR substr(m.id, 1, length(?1)) = ?1) AND (?2 = '' OR m.owner_user_id = ?2)
		AND (?3 = '' OR m.status = ?3) AND (?4 IS NULL OR m.engine_version = ?4)
		AND (?5 = -1 OR (m.id IN (SELECT value FROM json_each(?6))) = ?5)
		AND (?7 = '' OR instr(lower(m.alias), ?7) > 0 OR instr(lower(coalesce(u.email, '')), ?7) > 0)`
	var version any
	if q.Version != "" {
		version = q.Version
		if q.Version == "-" { // no version said yet
			version = ""
		}
	}
	args := []any{q.IDPrefix, q.Owner, q.Status, version, wantOnline, online, q.Search}
	var total int
	if err := r.db.QueryRowContext(ctx, `SELECT count(*)`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	order := map[string]string{"enrolled": "m.enrolled_at", "last_seen": "m.last_seen_at", "version": "m.engine_version",
		"name": "lower(m.alias)", "owner": "lower(coalesce(u.email, ''))"}[q.Sort]
	if order == "" {
		order = "m.enrolled_at"
	}
	rows, err := r.db.QueryContext(ctx, `SELECT m.id, m.alias, m.owner_user_id, coalesce(u.email, ''), m.status, m.engine_version,
		m.key_version, m.enrolled_at, m.last_seen_at, m.revoked_at`+where+` ORDER BY `+order+` `+dir(q.Desc)+` NULLS LAST, m.id `+
		dir(q.Desc)+` LIMIT ?8 OFFSET ?9`, append(args, q.Limit, q.Offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []adminview.MachineRow{}
	for rows.Next() {
		var m adminview.MachineRow
		var e int64
		var seen, rev sql.NullInt64
		if err := rows.Scan(&m.ID, &m.Name, &m.OwnerUserID, &m.OwnerEmail, &m.Status, &m.EngineVersion, &m.KeyVersion, &e, &seen,
			&rev); err != nil {
			return nil, 0, err
		}
		m.EnrolledMs, m.LastSeenMs, m.RevokedMs = ms(e), msNull(seen), msNull(rev)
		out = append(out, m)
	}
	return out, total, rows.Err()
}

// Machine reads the Machine page. ErrNotFound for an unknown id.
func (r *Reader) Machine(ctx context.Context, id string, now time.Time) (adminview.MachineDetail, error) {
	var d adminview.MachineDetail
	m := &d.Machine
	var e int64
	var seen, rev sql.NullInt64
	err := r.db.QueryRowContext(ctx, `SELECT m.id, m.owner_user_id, coalesce(u.email, ''), m.status, m.engine_version,
		m.key_version, m.enrolled_at, m.last_seen_at, m.revoked_at, m.alias, m.tenant_id, m.policy_epoch, m.public_key, m.enrollment_id
		FROM machines m LEFT JOIN users u ON u.id = m.owner_user_id WHERE m.id = ?`, id).
		Scan(&m.ID, &m.OwnerUserID, &m.OwnerEmail, &m.Status, &m.EngineVersion, &m.KeyVersion, &e, &seen, &rev, &m.Name, &m.TenantID,
			&m.PolicyEpoch, &m.PublicKey, &m.EnrollmentID)
	if errors.Is(err, sql.ErrNoRows) {
		return d, ErrNotFound
	}
	if err != nil {
		return d, err
	}
	m.EnrolledMs, m.LastSeenMs, m.RevokedMs = ms(e), msNull(seen), msNull(rev)
	m.Fingerprint, _ = protocol.HumanFingerprint(m.PublicKey) // 32 bytes by the schema's CHECK

	rows, err := r.db.QueryContext(ctx, `SELECT key_version, public_key, state, added_at FROM machine_keys WHERE machine_id = ?
		ORDER BY key_version DESC LIMIT 50`, id)
	if err != nil {
		return d, err
	}
	d.Keys = []adminview.MachineKey{}
	for rows.Next() {
		var k adminview.MachineKey
		var added int64
		if err := rows.Scan(&k.Version, &k.PublicKey, &k.State, &added); err != nil {
			rows.Close()
			return d, err
		}
		k.Fingerprint, _ = protocol.HumanFingerprint(k.PublicKey)
		k.AddedMs = ms(added)
		d.Keys = append(d.Keys, k)
	}
	rows.Close()

	es, _, err := r.Enrollments(ctx, adminview.EnrollmentQuery{ID: m.EnrollmentID, Limit: 1, Now: now})
	if err != nil {
		return d, err
	}
	if len(es) == 1 {
		d.Enrollment = &es[0]
	}

	var upd int64
	inv := adminview.Inventory{Terminals: map[string]int{}, Apps: map[string]int{}}
	switch err := r.db.QueryRowContext(ctx, `SELECT seq, updated_at, json_array_length(unknown) FROM inventories WHERE machine_id = ?`, id).
		Scan(&inv.Seq, &upd, &inv.Unknown); {
	case err == nil:
		inv.UpdatedMs = ms(upd)
		// Counts by kind and state only: never a name, port or anything
		// else an item carries.
		rows, err := r.db.QueryContext(ctx, `SELECT coalesce(json_extract(i.value, '$.ref.kind'), ''),
			coalesce(json_extract(i.value, '$.state'), ''), count(*)
			FROM inventories, json_each(inventories.resources) AS i WHERE inventories.machine_id = ? GROUP BY 1, 2`, id)
		if err != nil {
			return d, err
		}
		for rows.Next() {
			var kind, state string
			var n int
			if err := rows.Scan(&kind, &state, &n); err != nil {
				rows.Close()
				return d, err
			}
			if state == "" {
				state = "unknown"
			}
			switch kind {
			case "terminal":
				inv.Terminals[state] += n
			case "app":
				inv.Apps[state] += n
			}
		}
		rows.Close()
		d.Inventory = &inv
	case !errors.Is(err, sql.ErrNoRows):
		return d, err
	}
	d.Events, err = r.events(ctx, `a.machine_id = ?1`, id)
	return d, err
}

// ---- enrollments ------------------------------------------------------------

// Enrollments lists enrollments, newest first: no hostname, address or code;
// the approver's email and the machines' names beside their ids.
func (r *Reader) Enrollments(ctx context.Context, q adminview.EnrollmentQuery) ([]adminview.EnrollmentRow, int, error) {
	q.Offset, q.Limit = clampPage(q.Offset, q.Limit)
	where := ` WHERE (?1 = '' OR e.status = ?1) AND (?2 = '' OR e.id = ?2)`
	args := []any{q.Status, q.ID}
	var total int
	if err := r.db.QueryRowContext(ctx, `SELECT count(*) FROM enrollments e`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := r.db.QueryContext(ctx, `SELECT e.id, e.status, e.hint_os, e.hint_engine_version, e.start_net, e.created_at,
		e.expires_at, e.approved_at, e.consumed_at, e.last_poll_at, e.poll_interval, coalesce(e.approver_user_id,''),
		coalesce(au.email,''), coalesce(m.id,''), coalesce(m.alias,''), coalesce(e.replaces_machine_id,''), coalesce(rm.alias,'')
		FROM enrollments e LEFT JOIN users au ON au.id = e.approver_user_id
		LEFT JOIN machines m ON m.id = (SELECT x.id FROM machines x WHERE x.enrollment_id = e.id ORDER BY x.id LIMIT 1)
		LEFT JOIN machines rm ON rm.id = e.replaces_machine_id`+where+
		` ORDER BY e.created_at DESC, e.id DESC LIMIT ?3 OFFSET ?4`, append(args, q.Limit, q.Offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	now := unix(q.Now)
	out := []adminview.EnrollmentRow{}
	for rows.Next() {
		var e adminview.EnrollmentRow
		var c, x, interval int64
		var appr, cons, poll sql.NullInt64
		if err := rows.Scan(&e.ID, &e.Status, &e.OS, &e.EngineVersion, &e.Network, &c, &x, &appr, &cons, &poll, &interval,
			&e.ApproverUserID, &e.ApproverEmail, &e.MachineID, &e.MachineName, &e.ReplacesMachineID, &e.ReplacesMachineName); err != nil {
			return nil, 0, err
		}
		e.CreatedMs, e.ExpiresMs, e.ApprovedMs, e.ConsumedMs, e.LastPollMs = ms(c), ms(x), msNull(appr), msNull(cons), msNull(poll)
		open := e.Status == "pending" || e.Status == "approved"
		e.Expired = open && x <= now
		last := c
		if poll.Valid {
			last = poll.Int64
		}
		e.NotPolling = e.Status == "pending" && !e.Expired && last < now-3*interval
		out = append(out, e)
	}
	return out, total, rows.Err()
}

// ---- sign-ups ---------------------------------------------------------------

// Signups reads the Sign-ups page: entries without their own email (with
// the email of the user each is bound to), the newest refusals (when and
// from which network), the users no entry admits, the newest users and the
// disabled ones (with their emails).
func (r *Reader) Signups(ctx context.Context, now time.Time) (adminview.Signups, error) {
	var s adminview.Signups
	rows, err := r.db.QueryContext(ctx, `SELECT a.id, a.issuer, a.email IS NOT NULL, coalesce(a.subject,''), a.created_at, a.bound_at,
		coalesce(u.id,''), coalesce(u.email,''), coalesce(u.status,'') FROM allowlist a LEFT JOIN users u ON u.issuer = a.issuer AND u.subject = a.subject
		ORDER BY a.created_at DESC, a.id LIMIT 1001`)
	if err != nil {
		return s, err
	}
	s.Entries = []adminview.AllowEntry{}
	for rows.Next() {
		var e adminview.AllowEntry
		var c int64
		var b sql.NullInt64
		if err := rows.Scan(&e.ID, &e.Issuer, &e.HasEmail, &e.Subject, &c, &b, &e.UserID, &e.UserEmail, &e.UserStatus); err != nil {
			rows.Close()
			return s, err
		}
		e.Kind = "subject"
		if e.HasEmail {
			e.Kind = "email"
		}
		e.CreatedMs, e.BoundMs = ms(c), msNull(b)
		s.Entries = append(s.Entries, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return s, err
	}
	if len(s.Entries) > 1000 {
		s.Entries, s.EntriesTruncated = s.Entries[:1000], true
	}
	rows, err = r.db.QueryContext(ctx, `SELECT id, at, coalesce(client_ip,'') FROM audit_events WHERE type = 'signup.refused'
		ORDER BY id DESC LIMIT 50`)
	if err != nil {
		return s, err
	}
	s.Recent = []adminview.Refusal{}
	for rows.Next() {
		var f adminview.Refusal
		var at int64
		if err := rows.Scan(&f.ID, &at, &f.Network); err != nil {
			rows.Close()
			return s, err
		}
		f.AtMs = ms(at)
		s.Recent = append(s.Recent, f)
	}
	rows.Close()
	if err := r.db.QueryRowContext(ctx, `SELECT coalesce(sum(at >= ?),0), coalesce(sum(at >= ?),0) FROM audit_events
		WHERE type = 'signup.refused'`, unix(now.Add(-24*time.Hour)), unix(now.Add(-7*24*time.Hour))).Scan(&s.In24h, &s.In7d); err != nil {
		return s, err
	}
	const users = `SELECT id, email, issuer, status, created_at FROM users u `
	if s.WithoutEntry, err = r.signupUsers(ctx, users+`WHERE NOT EXISTS
		(SELECT 1 FROM allowlist a WHERE a.issuer = u.issuer AND a.subject = u.subject) ORDER BY created_at DESC, id LIMIT 500`); err != nil {
		return s, err
	}
	if s.RecentUsers, err = r.signupUsers(ctx, users+`ORDER BY created_at DESC, id LIMIT 50`); err != nil {
		return s, err
	}
	if s.DisabledUsers, err = r.signupUsers(ctx, users+`WHERE status = 'disabled' ORDER BY created_at DESC, id LIMIT 500`); err != nil {
		return s, err
	}
	return s, nil
}

// signupUsers reads a list of users for the Sign-ups page: q selects id,
// email, issuer, status and created_at.
func (r *Reader) signupUsers(ctx context.Context, q string) ([]adminview.SignupUser, error) {
	rows, err := r.db.QueryContext(ctx, q)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []adminview.SignupUser{}
	for rows.Next() {
		var u adminview.SignupUser
		var c int64
		if err := rows.Scan(&u.UserID, &u.UserEmail, &u.Issuer, &u.Status, &c); err != nil {
			return nil, err
		}
		u.CreatedMs = ms(c)
		out = append(out, u)
	}
	return out, rows.Err()
}

// EntryEmail is one allowlist entry's email ("" for an (iss, sub) entry).
// ErrNotFound for an unknown entry.
func (r *Reader) EntryEmail(ctx context.Context, id string) (string, error) {
	var e string
	err := r.db.QueryRowContext(ctx, `SELECT coalesce(email,'') FROM allowlist WHERE id = ?`, id).Scan(&e)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return e, err
}

// ---- relay ------------------------------------------------------------------

// relayAllowed is month's relay_usage rows, one per user and pool, with
// the pool's allowance for the user (allow: the operator's override of the
// pool's key, relay or relay_shared, else the plan's, the first argument
// for own and the third for shared; -1 unlimited) and whether it is an
// override. Arguments: the plan's own allowance, the month, the plan's
// shared allowance.
const relayAllowed = `(SELECT ru.user_id, ru.pool, ru.bytes,
		coalesce((SELECT o.value FROM entitlement_overrides o WHERE o.user_id = ru.user_id
			AND o.key = CASE ru.pool WHEN 'shared' THEN 'relay_shared' ELSE 'relay' END),
			CASE ru.pool WHEN 'shared' THEN ?3 ELSE ?1 END) AS allow,
		EXISTS (SELECT 1 FROM entitlement_overrides o WHERE o.user_id = ru.user_id
			AND o.key = CASE ru.pool WHEN 'shared' THEN 'relay_shared' ELSE 'relay' END) AS overridden
	FROM relay_usage ru WHERE ru.month = ?2)`

// relayOverNear counts, over relayAllowed's rows, the users with a pool
// at or over its allowance, and the users with a pool over 80% of its
// allowance but not at it: each user once per count, whichever pool (PR
// #250 review S3-7).
const relayOverNear = `count(DISTINCT CASE WHEN allow >= 0 AND bytes >= allow THEN user_id END),
		count(DISTINCT CASE WHEN allow > 0 AND bytes * 5 >= allow * 4 AND bytes < allow THEN user_id END)`

// Relay reads the Relay page for month: the months with usage, totals by
// month (12), the month's users' pools by bytes (the top 100), and the
// meter's report streams.
func (r *Reader) Relay(ctx context.Context, month string, allowance adminview.Allowances) (adminview.Relay, error) {
	rel := adminview.Relay{MonthQueried: month}
	rows, err := r.db.QueryContext(ctx, `SELECT month, sum(bytes), count(DISTINCT user_id) FROM relay_usage
		GROUP BY month ORDER BY month DESC LIMIT 24`)
	if err != nil {
		return rel, err
	}
	rel.Months, rel.Totals = []string{}, []adminview.RelayTotal{}
	for rows.Next() {
		var t adminview.RelayTotal
		if err := rows.Scan(&t.Month, &t.Bytes, &t.Users); err != nil {
			rows.Close()
			return rel, err
		}
		rel.Months = append(rel.Months, t.Month)
		if len(rel.Totals) < 12 {
			rel.Totals = append(rel.Totals, t)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return rel, err
	}
	if err := r.db.QueryRowContext(ctx, `SELECT coalesce(sum(bytes),0), coalesce(sum(CASE pool WHEN 'shared' THEN bytes END),0),
		count(DISTINCT user_id), `+relayOverNear+` FROM `+relayAllowed,
		allowance.Own, month, allowance.Shared).Scan(&rel.MonthBytes, &rel.MonthSharedBytes, &rel.ActiveUsers, &rel.Over, &rel.Near); err != nil {
		return rel, err
	}
	rows, err = r.db.QueryContext(ctx, `SELECT ra.user_id, coalesce(u.email,''), ra.pool, ra.bytes, ra.allow, ra.overridden FROM `+relayAllowed+`
		ra LEFT JOIN users u ON u.id = ra.user_id ORDER BY ra.bytes DESC, ra.user_id, ra.pool LIMIT 101`, allowance.Own, month, allowance.Shared)
	if err != nil {
		return rel, err
	}
	rel.Users = []adminview.RelayUser{}
	for rows.Next() {
		var u adminview.RelayUser
		if err := rows.Scan(&u.UserID, &u.UserEmail, &u.Pool, &u.Bytes, &u.AllowanceBytes, &u.Overridden); err != nil {
			rows.Close()
			return rel, err
		}
		if u.AllowanceBytes > 0 {
			u.Share = float64(u.Bytes) / float64(u.AllowanceBytes)
		}
		rel.Users = append(rel.Users, u)
	}
	rows.Close()
	if len(rel.Users) > 100 {
		rel.Users, rel.UsersMore = rel.Users[:100], true
	}
	rows, err = r.db.QueryContext(ctx, `SELECT coturn_boot, seq, seen_at FROM relay_meter ORDER BY seen_at DESC LIMIT 10`)
	if err != nil {
		return rel, err
	}
	defer rows.Close()
	rel.Streams = []adminview.MeterStream{}
	for rows.Next() {
		var s adminview.MeterStream
		var seen int64
		if err := rows.Scan(&s.Boot, &s.Seq, &seen); err != nil {
			return rel, err
		}
		if len(s.Boot) > 8 {
			s.Boot = s.Boot[:8]
		}
		s.SeenMs = ms(seen)
		rel.Streams = append(rel.Streams, s)
	}
	return rel, rows.Err()
}

// ---- audit ------------------------------------------------------------------

// Audit lists audit events, newest first, by event id.
func (r *Reader) Audit(ctx context.Context, q adminview.AuditQuery) ([]adminview.AuditEvent, error) {
	_, q.Limit = clampPage(0, q.Limit)
	var conds []string
	var args []any
	in := func(col string, vs []string, not bool) {
		if len(vs) == 0 {
			return
		}
		ph := strings.TrimSuffix(strings.Repeat("?,", len(vs)), ",")
		op := " IN "
		if not {
			op = " NOT IN "
		}
		conds = append(conds, col+op+"("+ph+")")
		for _, v := range vs {
			args = append(args, v)
		}
	}
	in("a.type", q.Types, false)
	in("a.type", q.NotTypes, true)
	if q.UserID != "" {
		conds = append(conds, `(a.actor_user_id = ? OR a.tenant_id IN (SELECT id FROM tenants WHERE personal_of = ?))`)
		args = append(args, q.UserID, q.UserID)
	}
	if q.MachineID != "" {
		conds, args = append(conds, `a.machine_id = ?`), append(args, q.MachineID)
	}
	if q.Enrollment != "" {
		conds, args = append(conds, `a.enrollment_id = ?`), append(args, q.Enrollment)
	}
	if q.Since != nil {
		conds, args = append(conds, `a.at >= ?`), append(args, unix(*q.Since))
	}
	if q.Until != nil {
		conds, args = append(conds, `a.at <= ?`), append(args, unix(*q.Until))
	}
	if q.Before > 0 {
		conds, args = append(conds, `a.id < ?`), append(args, q.Before)
	}
	where := ""
	if len(conds) > 0 {
		where = " WHERE " + strings.Join(conds, " AND ")
	}
	rows, err := r.db.QueryContext(ctx, `SELECT `+auditViewCols+` FROM audit_events a`+auditViewJoins+where+` ORDER BY a.id DESC LIMIT ?`,
		append(args, q.Limit)...)
	if err != nil {
		return nil, err
	}
	return scanEvents(rows)
}

// ---- system -----------------------------------------------------------------

// countedTables are the tables the System page counts.
var countedTables = []string{"users", "tenants", "sessions", "login_attempts", "enrollments", "machines", "machine_keys",
	"inventories", "workspaces", "allowlist", "audit_events", "signing_keys", "relay_handles", "relay_usage", "relay_meter"}

// Database reads the schema's history, the file's size and row counts.
func (r *Reader) Database(ctx context.Context) (adminview.Database, error) {
	db := adminview.Database{Counts: map[string]int{}, Migrations: []adminview.Migration{}}
	rows, err := r.db.QueryContext(ctx, `SELECT version, name, applied_at FROM schema_migrations ORDER BY version`)
	if err != nil {
		return db, err
	}
	for rows.Next() {
		var m adminview.Migration
		var at int64
		if err := rows.Scan(&m.Version, &m.Name, &at); err != nil {
			rows.Close()
			return db, err
		}
		m.AppliedMs = ms(at)
		db.Migrations = append(db.Migrations, m)
		db.SchemaVersion = max(db.SchemaVersion, m.Version)
	}
	rows.Close()
	if err := r.db.QueryRowContext(ctx, `SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()`).
		Scan(&db.SizeBytes); err != nil {
		return db, err
	}
	for _, t := range countedTables {
		var n int
		// The names are this file's constants, never input.
		if err := r.db.QueryRowContext(ctx, `SELECT count(*) FROM `+t).Scan(&n); err != nil {
			return db, err
		}
		db.Counts[t] = n
	}
	return db, nil
}

// SigningKeys lists the permit-signing keys' public state.
func (r *Reader) SigningKeys(ctx context.Context) ([]adminview.SigningKey, error) {
	rows, err := r.db.QueryContext(ctx, `SELECT kid, state, created_at, withdrawn_at FROM signing_keys ORDER BY created_at DESC LIMIT 50`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []adminview.SigningKey{}
	for rows.Next() {
		var k adminview.SigningKey
		var c int64
		var w sql.NullInt64
		if err := rows.Scan(&k.KID, &k.State, &c, &w); err != nil {
			return nil, err
		}
		k.CreatedMs, k.WithdrawnMs = ms(c), msNull(w)
		out = append(out, k)
	}
	return out, rows.Err()
}

// ---- reports ----------------------------------------------------------------

// Reports lists abuse reports, newest first, without their text; the
// reporter's and the subject's emails beside their ids.
func (r *Reader) Reports(ctx context.Context, offset, limit int) ([]adminview.ReportRow, int, error) {
	offset, limit = clampPage(offset, limit)
	var total int
	if err := r.db.QueryRowContext(ctx, `SELECT count(*) FROM reports`).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := r.db.QueryContext(ctx, `SELECT p.id, p.created_at, p.reason, coalesce(p.reporter_user_id,''), coalesce(ru.email,''),
		coalesce(p.subject_user_id,''), coalesce(su.email,''), coalesce(p.subject_grant_id,''), length(CAST(p.text AS BLOB))
		FROM reports p LEFT JOIN users ru ON ru.id = p.reporter_user_id LEFT JOIN users su ON su.id = p.subject_user_id
		ORDER BY p.created_at DESC, p.id DESC LIMIT ? OFFSET ?`, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []adminview.ReportRow{}
	for rows.Next() {
		var p adminview.ReportRow
		var c int64
		if err := rows.Scan(&p.ID, &c, &p.Reason, &p.ReporterUserID, &p.ReporterEmail, &p.SubjectUserID, &p.SubjectEmail,
			&p.SubjectGrantID, &p.TextBytes); err != nil {
			return nil, 0, err
		}
		p.CreatedMs = ms(c)
		out = append(out, p)
	}
	return out, total, rows.Err()
}

// ReportText is one report's text as stored, and the reported user's
// tenant ("" if none), for the view's audit row. ErrNotFound for an
// unknown report.
func (r *Reader) ReportText(ctx context.Context, id string) (text, tenantID string, err error) {
	err = r.db.QueryRowContext(ctx, `SELECT p.text, coalesce((SELECT t.id FROM tenants t WHERE t.personal_of = p.subject_user_id), '')
		FROM reports p WHERE p.id = ?`, id).Scan(&text, &tenantID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", ErrNotFound
	}
	return text, tenantID, err
}
