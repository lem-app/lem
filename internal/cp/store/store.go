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

// Package store is the control plane's SQLite database: versioned,
// forward-only migrations and the typed queries the handlers use.
//
// Driver: modernc.org/sqlite (BSD-3-Clause), a translation of SQLite to Go.
// It needs no cgo, so lem-control stays one static binary that cross-builds
// for every target; the fork already links it (internal/control/metrics),
// so it adds no module. The cgo alternative (mattn/go-sqlite3, MIT) would
// need a C toolchain per target and a libc at run time.
package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"modernc.org/sqlite" // registers "sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"github.com/lem-app/lem/internal/cp/audit"
)

// Errors the queries return. ErrNotFound covers both "absent" and "not
// visible in this state" so callers cannot tell them apart by accident.
var (
	ErrNotFound       = errors.New("store: not found")
	ErrConflict       = errors.New("store: state changed")
	ErrKeyKnown       = errors.New("store: device key already recorded")
	ErrTooManyPending = errors.New("store: too many pending")
	ErrCodeTaken      = errors.New("store: user code collision")
	ErrKeyWithdrawn   = errors.New("store: signing key was withdrawn")
	ErrNotInvited     = errors.New("store: no allowlist entry admits this identity")
	// ErrApproverInactive: the enrollment's approver was disabled since.
	ErrApproverInactive = errors.New("store: the approver is no longer active")
)

// DB is the control plane's database.
type DB struct {
	db  *sql.DB
	now func() time.Time
}

// SetClock sets the clock Record stamps events with. Call it before use.
func (d *DB) SetClock(now func() time.Time) { d.now = now }

// Open opens (creating it, mode 0600, if absent) and migrates the database
// at path, which must be absolute.
func Open(ctx context.Context, path string) (*DB, error) {
	if !filepath.IsAbs(path) {
		return nil, fmt.Errorf("store: path %q is not absolute", path)
	}
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("store: open %s: %w", path, err)
	}
	if err := f.Close(); err != nil {
		return nil, fmt.Errorf("store: open %s: %w", path, err)
	}
	q := url.Values{}
	q.Add("_pragma", "foreign_keys(1)")
	q.Add("_pragma", "busy_timeout(10000)")
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "synchronous(FULL)")
	q.Set("_txlock", "immediate") // writers queue at BEGIN instead of failing on upgrade
	// The path goes in as a URI path, escaped: a '?' or '#' in it cannot
	// add DSN parameters.
	dsn := (&url.URL{Scheme: "file", Path: path, RawQuery: q.Encode()}).String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("store: open %s: %w", path, err)
	}
	// Another process may be opening the same file (lem-control admin beside
	// the server): switching a new file to WAL is not covered by the busy
	// timeout, so a busy first contact is retried, for a few seconds.
	for attempt := 0; ; attempt++ {
		err = migrate(ctx, db, migrations)
		if err == nil {
			break
		}
		if !isBusy(err) || attempt >= openRetries {
			db.Close()
			return nil, err
		}
		select {
		case <-ctx.Done():
			db.Close()
			return nil, ctx.Err()
		case <-time.After(openRetryEvery):
		}
	}
	return &DB{db: db, now: time.Now}, nil
}

const (
	openRetries    = 50
	openRetryEvery = 100 * time.Millisecond
)

// isBusy reports SQLITE_BUSY or SQLITE_LOCKED, extended codes included.
func isBusy(err error) bool {
	var se *sqlite.Error
	if !errors.As(err, &se) {
		return false
	}
	c := se.Code() & 0xff
	return c == sqlite3.SQLITE_BUSY || c == sqlite3.SQLITE_LOCKED
}

// Close closes the database.
func (d *DB) Close() error { return d.db.Close() }

// SQL exposes the handle to tests in other packages.
func (d *DB) SQL() *sql.DB { return d.db }

// SchemaVersion is the highest applied migration.
func (d *DB) SchemaVersion(ctx context.Context) (int, error) {
	var v sql.NullInt64
	err := d.db.QueryRowContext(ctx, `SELECT max(version) FROM schema_migrations`).Scan(&v)
	return int(v.Int64), err
}

type execer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

func (d *DB) tx(ctx context.Context, f func(*sql.Tx) error) error {
	tx, err := d.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint:errcheck // a no-op after Commit
	if err := f(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// isUniqueViolation reports a UNIQUE or PRIMARY KEY constraint failure.
func isUniqueViolation(err error) bool {
	var se *sqlite.Error
	if !errors.As(err, &se) {
		return false
	}
	c := se.Code()
	return c == sqlite3.SQLITE_CONSTRAINT_UNIQUE || c == sqlite3.SQLITE_CONSTRAINT_PRIMARYKEY
}

func unix(t time.Time) int64 { return t.Unix() }

func fromUnix(s int64) time.Time { return time.Unix(s, 0).UTC() }

func nullUnix(n sql.NullInt64) *time.Time {
	if !n.Valid {
		return nil
	}
	t := fromUnix(n.Int64)
	return &t
}

func nullStr(s string) sql.NullString { return sql.NullString{String: s, Valid: s != ""} }

// ---- audit -----------------------------------------------------------------

// Record implements audit.Recorder.
func (d *DB) Record(ctx context.Context, e audit.Event) error {
	return insertAudit(ctx, d.db, d.now(), e)
}

func insertAudit(ctx context.Context, ex execer, at time.Time, e audit.Event) error {
	if err := e.Validate(); err != nil {
		return err
	}
	_, err := ex.ExecContext(ctx, `INSERT INTO audit_events
		(at, type, actor_user_id, tenant_id, machine_id, enrollment_id, session_sid, kid, allowlist_id, client_ip, reason,
		 alias, previous_alias, grant_id, grantee_user_id, resource_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		unix(at), string(e.Type), nullStr(e.ActorID), nullStr(e.TenantID), nullStr(e.MachineID),
		nullStr(e.Enrollment), nullStr(e.SessionSID), nullStr(e.KID), nullStr(e.Entry), nullStr(e.ClientIP), nullStr(e.Reason),
		nullStr(e.Alias), nullStr(e.PreviousAlias), nullStr(e.GrantID), nullStr(e.GranteeID), nullStr(e.ResourceID))
	if err != nil {
		return fmt.Errorf("store: audit: %w", err)
	}
	return nil
}

// AuditRecord is a stored audit event.
type AuditRecord struct {
	ID int64
	At time.Time
	audit.Event
}

// AuditEvents returns the events of one type (all types when typ is
// empty), oldest first.
func (d *DB) AuditEvents(ctx context.Context, typ audit.Type) ([]AuditRecord, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT id, at, type,
		coalesce(actor_user_id,''), coalesce(tenant_id,''), coalesce(machine_id,''),
		coalesce(enrollment_id,''), coalesce(session_sid,''), coalesce(kid,''), coalesce(allowlist_id,''),
		coalesce(client_ip,''), coalesce(reason,''), coalesce(alias,''), coalesce(previous_alias,''),
		coalesce(grant_id,''), coalesce(grantee_user_id,''), coalesce(resource_id,'')
		FROM audit_events WHERE ? = '' OR type = ? ORDER BY id`, string(typ), string(typ))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []AuditRecord
	for rows.Next() {
		var r AuditRecord
		var at int64
		var t string
		if err := rows.Scan(&r.ID, &at, &t, &r.ActorID, &r.TenantID, &r.MachineID,
			&r.Enrollment, &r.SessionSID, &r.KID, &r.Entry, &r.ClientIP, &r.Reason, &r.Alias, &r.PreviousAlias,
			&r.GrantID, &r.GranteeID, &r.ResourceID); err != nil {
			return nil, err
		}
		r.At, r.Type = fromUnix(at), audit.Type(t)
		out = append(out, r)
	}
	return out, rows.Err()
}

// ---- users and tenants -----------------------------------------------------

// User is one person, identified by (Issuer, Subject) (ADR-0002 §4). The
// email and name are display only and never link accounts.
type User struct {
	ID            string
	Issuer        string
	Subject       string
	Email         string
	EmailVerified bool // as the issuer asserted it
	DisplayName   string
	Status        string
	CreatedAt     time.Time
}

// Name is the name shown for the user: the provider's name, else the
// email, else a fixed text (the wire contract requires a name).
func (u User) Name() string {
	switch {
	case u.DisplayName != "":
		return u.DisplayName
	case len(u.Email) >= 3:
		return u.Email
	}
	return "Unnamed account"
}

// Active reports whether the user may act.
func (u User) Active() bool { return u.Status == "active" }

// Tenant is a tenant. In the alpha every tenant is a user's personal one.
type Tenant struct {
	ID         string
	Kind       string
	Name       string
	PersonalOf string
}

// Identity is what sign-in learned from a validated id_token.
type Identity struct {
	Issuer        string
	Subject       string
	Email         string
	EmailVerified bool
	DisplayName   string
}

// SignInUser admits the identity (Admission), then finds the user for
// (iss, sub) or creates it with its personal tenant and owner membership,
// and refreshes the display fields, all in one transaction. created reports
// a new user. An identity the allowlist refuses gets ErrNotInvited and the
// transaction writes nothing: no user, no tenant, no binding.
func (d *DB) SignInUser(ctx context.Context, id Identity, adm Admission, newUserID, newTenantID, tenantName string, now time.Time) (u User, t Tenant, created bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		entry, bound, err := admit(ctx, tx, id, adm, now)
		if err != nil {
			return err
		}
		if entry == "" && !adm.Open {
			return ErrNotInvited
		}
		var uid string
		switch err := tx.QueryRowContext(ctx, `SELECT id FROM users WHERE issuer = ? AND subject = ?`,
			id.Issuer, id.Subject).Scan(&uid); {
		case errors.Is(err, sql.ErrNoRows):
			created = true
			uid = newUserID
			if _, err := tx.ExecContext(ctx, `INSERT INTO users
				(id, issuer, subject, email, email_verified, display_name, status, created_at)
				VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
				uid, id.Issuer, id.Subject, id.Email, id.EmailVerified, id.DisplayName, unix(now)); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO tenants (id, kind, name, personal_of, created_at)
				VALUES (?, 'personal', ?, ?, ?)`, newTenantID, tenantName, uid, unix(now)); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO memberships (tenant_id, user_id, role, created_at)
				VALUES (?, ?, 'owner', ?)`, newTenantID, uid, unix(now)); err != nil {
				return err
			}
			if err := insertAudit(ctx, tx, now, audit.Event{Type: audit.UserCreated, ActorID: uid, TenantID: newTenantID, Entry: entry}); err != nil {
				return err
			}
		case err != nil:
			return err
		default:
			if _, err := tx.ExecContext(ctx, `UPDATE users SET email = ?, email_verified = ?, display_name = ?
				WHERE id = ?`, id.Email, id.EmailVerified, id.DisplayName, uid); err != nil {
				return err
			}
			// The status is never changed here: only `admin disallow` disables
			// and only `admin allow <provider> <issuer> <subject>` re-enables
			// (review signup-allowlist-1, M1).
		}
		if bound {
			if err := insertAudit(ctx, tx, now, audit.Event{Type: audit.AllowlistBound, ActorID: uid, Entry: entry}); err != nil {
				return err
			}
		}
		if u, err = userByID(ctx, tx, uid); err != nil {
			return err
		}
		t, err = personalTenant(ctx, tx, uid)
		return err
	})
	return u, t, created, err
}

type queryer interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

const userCols = `id, issuer, subject, email, email_verified, display_name, status, created_at`

func scanUser(row *sql.Row) (User, error) {
	var u User
	var created int64
	err := row.Scan(&u.ID, &u.Issuer, &u.Subject, &u.Email, &u.EmailVerified, &u.DisplayName, &u.Status, &created)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, ErrNotFound
	}
	u.CreatedAt = fromUnix(created)
	return u, err
}

func userByID(ctx context.Context, q queryer, id string) (User, error) {
	return scanUser(q.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE id = ?`, id))
}

// UserByID returns a user.
func (d *DB) UserByID(ctx context.Context, id string) (User, error) { return userByID(ctx, d.db, id) }

func personalTenant(ctx context.Context, q queryer, userID string) (Tenant, error) {
	var t Tenant
	err := q.QueryRowContext(ctx, `SELECT id, kind, name, personal_of FROM tenants WHERE personal_of = ?`,
		userID).Scan(&t.ID, &t.Kind, &t.Name, &t.PersonalOf)
	if errors.Is(err, sql.ErrNoRows) {
		return Tenant{}, ErrNotFound
	}
	return t, err
}

// PersonalTenant returns the user's personal tenant.
func (d *DB) PersonalTenant(ctx context.Context, userID string) (Tenant, error) {
	return personalTenant(ctx, d.db, userID)
}

// TenantByID returns a tenant.
func (d *DB) TenantByID(ctx context.Context, id string) (Tenant, error) {
	var t Tenant
	err := d.db.QueryRowContext(ctx, `SELECT id, kind, name, personal_of FROM tenants WHERE id = ?`,
		id).Scan(&t.ID, &t.Kind, &t.Name, &t.PersonalOf)
	if errors.Is(err, sql.ErrNoRows) {
		return Tenant{}, ErrNotFound
	}
	return t, err
}

// Role returns the user's role in the tenant, or ErrNotFound.
func (d *DB) Role(ctx context.Context, tenantID, userID string) (string, error) {
	var role string
	err := d.db.QueryRowContext(ctx, `SELECT role FROM memberships WHERE tenant_id = ? AND user_id = ?`,
		tenantID, userID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return role, err
}

// ---- sign-in attempts ------------------------------------------------------

// LoginAttempt is the server side of one authorization request: the
// preauth row of ADR-0002 §4.
type LoginAttempt struct {
	CookieHash   []byte
	StateHash    []byte
	NonceHash    []byte
	PKCEVerifier string
	IssuerSlug   string
	ReturnTo     string
	StepUpSID    string // set for a step-up: the session it re-authenticates
	ClientNet    string
	CreatedAt    time.Time
	ExpiresAt    time.Time
}

// CreateLoginAttempt stores a sign-in attempt unless the client's network
// already has maxLive unexpired ones. Expired attempts are pruned first.
func (d *DB) CreateLoginAttempt(ctx context.Context, a LoginAttempt, maxLive int) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		now := unix(a.CreatedAt)
		if _, err := tx.ExecContext(ctx, `DELETE FROM login_attempts WHERE expires_at <= ?`, now); err != nil {
			return err
		}
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM login_attempts WHERE client_net = ?`,
			a.ClientNet).Scan(&n); err != nil {
			return err
		}
		if n >= maxLive {
			return ErrTooManyPending
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO login_attempts
			(cookie_hash, state_hash, nonce_hash, pkce_verifier, issuer_slug, return_to, step_up_sid, client_net, created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			a.CookieHash, a.StateHash, a.NonceHash, a.PKCEVerifier, a.IssuerSlug, a.ReturnTo,
			nullStr(a.StepUpSID), a.ClientNet, now, unix(a.ExpiresAt))
		return err
	})
}

// ConsumeLoginAttempt deletes and returns the attempt for this preauth
// cookie: single use whatever the outcome. An expired one is ErrNotFound.
func (d *DB) ConsumeLoginAttempt(ctx context.Context, cookieHash []byte, now time.Time) (LoginAttempt, error) {
	var a LoginAttempt
	var created, expires int64
	var stepUp sql.NullString
	err := d.db.QueryRowContext(ctx, `DELETE FROM login_attempts WHERE cookie_hash = ?
		RETURNING cookie_hash, state_hash, nonce_hash, pkce_verifier, issuer_slug, return_to, step_up_sid, client_net, created_at, expires_at`,
		cookieHash).Scan(&a.CookieHash, &a.StateHash, &a.NonceHash, &a.PKCEVerifier, &a.IssuerSlug,
		&a.ReturnTo, &stepUp, &a.ClientNet, &created, &expires)
	if errors.Is(err, sql.ErrNoRows) {
		return LoginAttempt{}, ErrNotFound
	}
	if err != nil {
		return LoginAttempt{}, err
	}
	a.StepUpSID, a.CreatedAt, a.ExpiresAt = stepUp.String, fromUnix(created), fromUnix(expires)
	if !now.Before(a.ExpiresAt) {
		return LoginAttempt{}, ErrNotFound
	}
	return a, nil
}

// ---- sessions --------------------------------------------------------------

// Session is a sign-in session. The cookie value itself is never stored;
// SID is the independent random id that permits carry (ADR-0002 §4).
type Session struct {
	SID    string
	UserID string
	// AuthTime is the provider's auth_time from the last callback, nil when
	// it sent none: display and audit only (ADR-0007 §3.3).
	AuthTime *time.Time
	// LastAuthAt is the time of the session's last successful callback, its
	// sign-in or a later step-up: what re-authentication freshness counts
	// from (ADR-0007 §3.3).
	LastAuthAt       time.Time
	CreatedAt        time.Time
	LastSeenAt       time.Time
	IdleExpiresAt    time.Time
	AbsoluteExpireAt time.Time
	// CreatedNetwork is the sign-in's IPv4 /24 or IPv6 /48, and CreatedAgent
	// a browser and OS summary; both "" when unknown (ADR-0007 §3.4).
	CreatedNetwork string
	CreatedAgent   string
}

// CreateSession stores a new session under the hash of its cookie.
func (d *DB) CreateSession(ctx context.Context, tokenHash []byte, s Session, e audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		var authTime sql.NullInt64
		if s.AuthTime != nil {
			authTime = sql.NullInt64{Int64: unix(*s.AuthTime), Valid: true}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO sessions
			(token_hash, sid, user_id, auth_time, last_auth_at, created_at, last_seen_at, idle_expires_at,
			 absolute_expires_at, created_network, created_agent)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			tokenHash, s.SID, s.UserID, authTime, unix(s.LastAuthAt), unix(s.CreatedAt), unix(s.LastSeenAt),
			unix(s.IdleExpiresAt), unix(s.AbsoluteExpireAt), s.CreatedNetwork, s.CreatedAgent); err != nil {
			return err
		}
		return insertAudit(ctx, tx, s.CreatedAt, e)
	})
}

const sessionCols = `sid, user_id, auth_time, last_auth_at, created_at, last_seen_at, idle_expires_at,
	absolute_expires_at, created_network, created_agent`

func scanSession(row rowScanner) (Session, error) {
	var s Session
	var authTime sql.NullInt64
	var lastAuth, created, seen, idle, abs int64
	err := row.Scan(&s.SID, &s.UserID, &authTime, &lastAuth, &created, &seen, &idle, &abs,
		&s.CreatedNetwork, &s.CreatedAgent)
	if errors.Is(err, sql.ErrNoRows) {
		return Session{}, ErrNotFound
	}
	if err != nil {
		return Session{}, err
	}
	s.AuthTime, s.LastAuthAt = nullUnix(authTime), fromUnix(lastAuth)
	s.CreatedAt, s.LastSeenAt = fromUnix(created), fromUnix(seen)
	s.IdleExpiresAt, s.AbsoluteExpireAt = fromUnix(idle), fromUnix(abs)
	return s, nil
}

// LiveSession returns the session for this cookie hash if it is neither
// revoked nor past either expiry.
func (d *DB) LiveSession(ctx context.Context, tokenHash []byte, now time.Time) (Session, error) {
	return scanSession(d.db.QueryRowContext(ctx, `SELECT `+sessionCols+` FROM sessions
		WHERE token_hash = ? AND revoked_at IS NULL AND idle_expires_at > ? AND absolute_expires_at > ?`,
		tokenHash, unix(now), unix(now)))
}

// LiveSessionBySID is LiveSession by sid, for the control channel's lease
// checks.
func (d *DB) LiveSessionBySID(ctx context.Context, sid string, now time.Time) (Session, error) {
	return scanSession(d.db.QueryRowContext(ctx, `SELECT `+sessionCols+` FROM sessions
		WHERE sid = ? AND revoked_at IS NULL AND idle_expires_at > ? AND absolute_expires_at > ?`,
		sid, unix(now), unix(now)))
}

// TouchSession records activity: the idle expiry moves to now+idle, capped
// by the absolute expiry.
func (d *DB) TouchSession(ctx context.Context, sid string, now time.Time, idle time.Duration) error {
	_, err := d.db.ExecContext(ctx, `UPDATE sessions SET last_seen_at = ?,
		idle_expires_at = min(?, absolute_expires_at) WHERE sid = ? AND revoked_at IS NULL`,
		unix(now), unix(now.Add(idle)), sid)
	return err
}

// StepUpSession records a successful step-up on a live session, in one
// transaction: the callback's time (what freshness counts from), the
// provider's auth_time if it sent one (display and audit only), and a new
// cookie hash, so the cookie the session had before stops working (the sid
// is kept: leases are tied to it).
func (d *DB) StepUpSession(ctx context.Context, sid string, newTokenHash []byte, authTime *time.Time, now time.Time, e audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		var at sql.NullInt64
		if authTime != nil {
			at = sql.NullInt64{Int64: unix(*authTime), Valid: true}
		}
		res, err := tx.ExecContext(ctx, `UPDATE sessions SET last_auth_at = ?, auth_time = ?, token_hash = ?
			WHERE sid = ? AND revoked_at IS NULL`, unix(now), at, newTokenHash, sid)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return ErrNotFound
		}
		return insertAudit(ctx, tx, now, e)
	})
}

// EndStaleSessions marks revoked every session past either expiry, or
// whose user is disabled, and returns them, each with an audit record.
func (d *DB) EndStaleSessions(ctx context.Context, now time.Time) ([]Session, error) {
	var out []Session
	err := d.tx(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `UPDATE sessions SET revoked_at = ?
			WHERE revoked_at IS NULL AND (idle_expires_at <= ? OR absolute_expires_at <= ?
				OR user_id IN (SELECT id FROM users WHERE status != 'active'))
			RETURNING `+sessionCols, unix(now), unix(now), unix(now))
		if err != nil {
			return err
		}
		for rows.Next() {
			s, err := scanSession(rows)
			if err != nil {
				rows.Close()
				return err
			}
			out = append(out, s)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		tabs := map[string]string{}
		for _, s := range out {
			reason, tab := "expired", TabExpired
			if s.IdleExpiresAt.After(now) && s.AbsoluteExpireAt.After(now) {
				reason, tab = "user_disabled", TabSignedOut
			}
			tabs[s.SID] = tab
			if err := insertAudit(ctx, tx, now, audit.Event{
				Type: audit.SessionRevoked, ActorID: s.UserID, SessionSID: s.SID, Reason: reason,
			}); err != nil {
				return err
			}
		}
		return endTabsOfSessions(ctx, tx, now, tabs)
	})
	return out, err
}

// RevokeSession revokes the session for this cookie hash and returns it.
// Revoking an already revoked or unknown session returns ErrNotFound.
func (d *DB) RevokeSession(ctx context.Context, tokenHash []byte, now time.Time, e audit.Event) (Session, error) {
	var s Session
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var err error
		s, err = scanSession(tx.QueryRowContext(ctx, `UPDATE sessions SET revoked_at = ?
			WHERE token_hash = ? AND revoked_at IS NULL RETURNING `+sessionCols, unix(now), tokenHash))
		if err != nil {
			return err
		}
		e.SessionSID, e.ActorID = s.SID, s.UserID
		if err := endTabsOfSessions(ctx, tx, now, map[string]string{s.SID: TabSignedOut}); err != nil {
			return err
		}
		return insertAudit(ctx, tx, now, e)
	})
	return s, err
}

// LiveSessionsOfUser lists the user's live sessions, newest first, at most
// limit (ADR-0007 §3.4's recent sign-ins).
func (d *DB) LiveSessionsOfUser(ctx context.Context, userID string, now time.Time, limit int) ([]Session, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT `+sessionCols+` FROM sessions
		WHERE user_id = ? AND revoked_at IS NULL AND idle_expires_at > ? AND absolute_expires_at > ?
		ORDER BY created_at DESC, sid LIMIT ?`, userID, unix(now), unix(now), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Session
	for rows.Next() {
		s, err := scanSession(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// RevokeUserSessions revokes every unrevoked session of the user (sign out
// everywhere, ADR-0007 §3.4), each with its audit event e, in one
// transaction, and returns them.
func (d *DB) RevokeUserSessions(ctx context.Context, userID string, now time.Time, e audit.Event) ([]Session, error) {
	var out []Session
	err := d.tx(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `UPDATE sessions SET revoked_at = ?
			WHERE user_id = ? AND revoked_at IS NULL RETURNING `+sessionCols, unix(now), userID)
		if err != nil {
			return err
		}
		for rows.Next() {
			s, err := scanSession(rows)
			if err != nil {
				rows.Close()
				return err
			}
			out = append(out, s)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		tabs := map[string]string{}
		for _, s := range out {
			ev := e
			ev.SessionSID, ev.ActorID = s.SID, s.UserID
			if err := insertAudit(ctx, tx, now, ev); err != nil {
				return err
			}
			tabs[s.SID] = TabSignedOut
		}
		return endTabsOfSessions(ctx, tx, now, tabs)
	})
	return out, err
}

// ---- machines --------------------------------------------------------------

// Machine is an enrolled machine (ADR-0002 §3). Continuity tokens are kept
// as hashes.
type Machine struct {
	ID                    string
	TenantID              string
	OwnerUserID           string
	Alias                 string
	PublicKey             []byte
	KeyVersion            uint32
	Status                string
	PolicyEpoch           uint64
	ContinuityCurHash     []byte
	ContinuityPendingHash []byte
	EnrollmentID          string
	EnrolledAt            time.Time
	RevokedAt             *time.Time
	LastSeenAt            *time.Time
	// EngineVersion is the engine_version of the machine's last hello
	// (printable ASCII, at most 64 bytes): display text only. "" before one.
	EngineVersion string
}

const machineCols = `id, tenant_id, owner_user_id, alias, public_key, key_version, status, policy_epoch,
	continuity_cur_hash, continuity_pending_hash, enrollment_id, enrolled_at, revoked_at, last_seen_at, engine_version`

type rowScanner interface{ Scan(dest ...any) error }

func scanMachine(row rowScanner) (Machine, error) {
	var m Machine
	var enrolled int64
	var revoked, seen sql.NullInt64
	err := row.Scan(&m.ID, &m.TenantID, &m.OwnerUserID, &m.Alias, &m.PublicKey, &m.KeyVersion, &m.Status,
		&m.PolicyEpoch, &m.ContinuityCurHash, &m.ContinuityPendingHash, &m.EnrollmentID, &enrolled, &revoked, &seen,
		&m.EngineVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return Machine{}, ErrNotFound
	}
	if err != nil {
		return Machine{}, err
	}
	m.EnrolledAt, m.RevokedAt, m.LastSeenAt = fromUnix(enrolled), nullUnix(revoked), nullUnix(seen)
	return m, nil
}

// MachineDirectory looks machines up; the next task's control channel
// authenticates an engine through it (ADR-0002 §7.1: by machine_id, then
// the signature with the current key).
type MachineDirectory interface {
	MachineByID(ctx context.Context, id string) (Machine, error)
	MachineByPublicKey(ctx context.Context, pub []byte) (Machine, error)
	MachinesByTenant(ctx context.Context, tenantID string) ([]Machine, error)
}

var (
	_ MachineDirectory = (*DB)(nil)
	_ audit.Recorder   = (*DB)(nil)
)

// MachineByID returns a machine in any status.
func (d *DB) MachineByID(ctx context.Context, id string) (Machine, error) {
	return scanMachine(d.db.QueryRowContext(ctx, `SELECT `+machineCols+` FROM machines WHERE id = ?`, id))
}

// MachineByPublicKey returns the machine whose current key this is.
func (d *DB) MachineByPublicKey(ctx context.Context, pub []byte) (Machine, error) {
	return scanMachine(d.db.QueryRowContext(ctx, `SELECT `+machineCols+` FROM machines WHERE public_key = ?`, pub))
}

// MachinesByTenant lists a tenant's machines, oldest first.
func (d *DB) MachinesByTenant(ctx context.Context, tenantID string) ([]Machine, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT `+machineCols+` FROM machines WHERE tenant_id = ?
		ORDER BY enrolled_at, id`, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Machine
	for rows.Next() {
		m, err := scanMachine(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// RevokeMachine removes a machine for good (ADR-0002 §10, §11): status
// revoked, its policy epoch raised (every grant on it is void), its
// continuity tokens cleared, and the audit event, in one transaction. Its
// keys stay recorded, so they are refused at authentication (4010 with a
// valid signature) and at any later enrollment start. It reports whether
// the machine was active: revoking a revoked machine changes nothing.
func (d *DB) RevokeMachine(ctx context.Context, id string, now time.Time, ev audit.Event) (changed bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE machines SET status = 'revoked', revoked_at = ?,
			policy_epoch = policy_epoch + 1, continuity_cur_hash = NULL, continuity_pending_hash = NULL
			WHERE id = ? AND status = 'active'`, unix(now), id)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil || n != 1 {
			return err
		}
		changed = true
		ev.MachineID = id
		return insertAudit(ctx, tx, now, ev)
	})
	return changed, err
}

// ErrAliasTaken is returned when another of the tenant's machines holds
// the alias asked for (sameAlias).
var ErrAliasTaken = errors.New("store: alias taken")

// SameAlias reports whether two aliases are the same name: equal under
// Unicode simple case folding once leading and trailing white space is
// trimmed, the rule the engine applies to terminal and app names.
func SameAlias(a, b string) bool {
	return strings.EqualFold(strings.TrimSpace(a), strings.TrimSpace(b))
}

// aliasHolder returns the ID of what holds alias's name in the tenant, or
// "": an active machine other than except, or a new machine approved and
// not yet confirmed (its approval chose the alias, and confirming it
// inserts the machine without another look). A removed machine holds no
// name, and neither does a replacement's enrollment (the machine it
// replaces keeps its own alias). Run it in the transaction that writes
// the alias: every writing transaction takes the database's write lock at
// BEGIN (_txlock=immediate), so the check and the write are one step for
// every other writer. Duplicates made before the rule are left alone.
func aliasHolder(ctx context.Context, tx *sql.Tx, tenantID, alias, except string, now time.Time) (string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, alias FROM machines WHERE tenant_id = ? AND status = 'active' AND id != ?
		UNION ALL SELECT id, alias FROM enrollments WHERE tenant_id = ? AND status = 'approved'
			AND consumed_at IS NULL AND expires_at > ? AND replaces_machine_id IS NULL AND alias IS NOT NULL`,
		tenantID, except, tenantID, unix(now))
	if err != nil {
		return "", err
	}
	defer rows.Close()
	for rows.Next() {
		var id, a string
		if err := rows.Scan(&id, &a); err != nil {
			return "", err
		}
		if SameAlias(a, alias) {
			return id, nil
		}
	}
	return "", rows.Err()
}

// RenameMachine sets an active machine's alias (POST /v1/machines/{id}/
// rename) and records ev (machine.renamed, with the old and the new
// alias), in one transaction. The machine must be active and in tenantID
// (ErrNotFound otherwise, as for an unknown one). Another's alias is
// ErrAliasTaken; the machine's own, recased or respaced, is not. It
// reports whether the alias changed: the same alias, byte for byte,
// changes nothing and records nothing.
func (d *DB) RenameMachine(ctx context.Context, id, tenantID, alias string, now time.Time, ev audit.Event) (changed bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		var old string
		err := tx.QueryRowContext(ctx, `SELECT alias FROM machines WHERE id = ? AND tenant_id = ? AND status = 'active'`,
			id, tenantID).Scan(&old)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if old == alias {
			return nil
		}
		if !SameAlias(old, alias) {
			holder, err := aliasHolder(ctx, tx, tenantID, alias, id, now)
			if err != nil {
				return err
			}
			if holder != "" {
				return ErrAliasTaken
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE machines SET alias = ? WHERE id = ? AND status = 'active'`,
			alias, id); err != nil {
			return err
		}
		changed = true
		// The old alias may predate the label grammar: recorded as
		// none, so such a machine can always be renamed to a valid one.
		ev.MachineID, ev.TenantID, ev.Alias, ev.PreviousAlias = id, tenantID, alias, audit.RecordableAlias(old)
		return insertAudit(ctx, tx, now, ev)
	})
	return changed, err
}

// MachineNotice is a machine added to a tenant, or re-keyed (a
// replacement), as the audit recorded its confirmation (ADR-0007 §3.4).
type MachineNotice struct {
	Seq          int64 // the confirmation's audit event id: the acknowledgement cursor
	MachineID    string
	Alias        string // the machine's alias at the confirmation (migration 11)
	CurrentAlias string // the machine's alias now
	At           time.Time
	Rekeyed      bool
	ApproverIP   string // the approving request's address; "" if unknown
}

// machineNoticesSQL reads only the window: the outer rows through
// audit_events_tenant_type_at (migration 5), and each correlated lookup by
// its type and time there too, so /v1/me never walks a tenant's whole audit
// history. A confirmation's events share its transaction's time; the
// approval came before it.
var machineNoticesSQL = `SELECT c.id, c.machine_id, coalesce(c.alias, m.alias), m.alias, c.at,
	EXISTS (SELECT 1 FROM audit_events k WHERE k.tenant_id = c.tenant_id
		AND k.type = 'machine.key_replaced' AND k.at = c.at AND k.enrollment_id = c.enrollment_id),
	coalesce((SELECT a.client_ip FROM audit_events a WHERE a.tenant_id = c.tenant_id
		AND a.type = 'enrollment.approved' AND a.at <= c.at AND a.enrollment_id = c.enrollment_id
		ORDER BY a.at DESC LIMIT 1), '')
	FROM audit_events c JOIN machines m ON m.id = c.machine_id
	WHERE c.tenant_id = ? AND c.type = 'machine.enrolled' AND c.at >= ? AND c.id > ?
	ORDER BY c.at DESC, c.id DESC LIMIT ?`

// MachineNotices returns the tenant's machines confirmed (enrolled or
// re-keyed) at or after since and with an audit id after afterSeq, newest
// first, at most limit, each with the address its approval came from. A
// replacement records machine.enrolled and machine.key_replaced for one
// enrollment; it is one notice.
func (d *DB) MachineNotices(ctx context.Context, tenantID string, since time.Time, afterSeq int64, limit int) ([]MachineNotice, error) {
	rows, err := d.db.QueryContext(ctx, machineNoticesSQL, tenantID, unix(since), afterSeq, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []MachineNotice
	for rows.Next() {
		var n MachineNotice
		var at int64
		if err := rows.Scan(&n.Seq, &n.MachineID, &n.Alias, &n.CurrentAlias, &at, &n.Rekeyed, &n.ApproverIP); err != nil {
			return nil, err
		}
		n.At = fromUnix(at)
		out = append(out, n)
	}
	return out, rows.Err()
}

// NoticesSeen is the cursor through which the user acknowledged the
// machine notices (migration 8): a machine.enrolled audit id, 0 if never.
func (d *DB) NoticesSeen(ctx context.Context, userID string) (int64, error) {
	var seq int64
	err := d.db.QueryRowContext(ctx, `SELECT notices_seen_id FROM users WHERE id = ?`, userID).Scan(&seq)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrNotFound
	}
	return seq, err
}

// AckNotices records that the user acknowledged the machine notices of
// their tenant through seq. seq is bounded by the newest machine.enrolled
// event the tenant has now, so an acknowledgement never covers a
// confirmation that did not exist yet, whatever the client sent. It only
// moves forward: a delayed acknowledgement from another tab changes
// nothing. ev is recorded, in the same transaction, only when it moved.
func (d *DB) AckNotices(ctx context.Context, userID, tenantID string, seq int64, now time.Time, ev audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		var newest int64
		if err := tx.QueryRowContext(ctx, `SELECT coalesce(max(id), 0) FROM audit_events
			WHERE tenant_id = ? AND type = 'machine.enrolled'`, tenantID).Scan(&newest); err != nil {
			return err
		}
		seq = min(seq, newest)
		res, err := tx.ExecContext(ctx, `UPDATE users SET notices_seen_id = ?
			WHERE id = ? AND notices_seen_id < ?`, seq, userID, seq)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return err
		}
		ev.ActorID = userID
		return insertAudit(ctx, tx, now, ev)
	})
}

// KeyEverRecorded reports whether any machine ever held pub.
func (d *DB) KeyEverRecorded(ctx context.Context, pub []byte) (bool, error) {
	var n int
	err := d.db.QueryRowContext(ctx, `SELECT count(*) FROM machine_keys WHERE public_key = ?`, pub).Scan(&n)
	return n > 0, err
}

// ---- enrollments -----------------------------------------------------------

// Enrollment states.
const (
	EnrollPending   = "pending"
	EnrollApproved  = "approved"
	EnrollConfirmed = "confirmed"
	EnrollDenied    = "denied"
)

// Enrollment is one device-code enrollment (ADR-0002 §6).
type Enrollment struct {
	ID                string
	DeviceCodeHash    []byte
	UserCodeHash      []byte
	DevicePub         []byte
	EnrollChallenge   []byte
	HintHostname      string
	HintOS            string
	HintEngineVersion string
	StartIP           string
	StartNet          string
	Status            string
	TenantID          string
	ApproverUserID    string
	Alias             string
	ReplacesMachineID string
	PollInterval      time.Duration
	LastPollAt        *time.Time
	CreatedAt         time.Time
	ExpiresAt         time.Time
	ApprovedAt        *time.Time
	ConsumedAt        *time.Time
}

const enrollCols = `id, device_code_hash, user_code_hash, device_pub, enroll_challenge, hint_hostname,
	hint_os, hint_engine_version, start_ip, start_net, status, coalesce(tenant_id,''), coalesce(approver_user_id,''),
	coalesce(alias,''), coalesce(replaces_machine_id,''), poll_interval, last_poll_at, created_at,
	expires_at, approved_at, consumed_at`

func scanEnrollment(row *sql.Row) (Enrollment, error) {
	var e Enrollment
	var interval, created, expires int64
	var lastPoll, approved, consumed sql.NullInt64
	err := row.Scan(&e.ID, &e.DeviceCodeHash, &e.UserCodeHash, &e.DevicePub, &e.EnrollChallenge,
		&e.HintHostname, &e.HintOS, &e.HintEngineVersion, &e.StartIP, &e.StartNet, &e.Status, &e.TenantID,
		&e.ApproverUserID, &e.Alias, &e.ReplacesMachineID, &interval, &lastPoll, &created, &expires,
		&approved, &consumed)
	if errors.Is(err, sql.ErrNoRows) {
		return Enrollment{}, ErrNotFound
	}
	if err != nil {
		return Enrollment{}, err
	}
	e.PollInterval = time.Duration(interval) * time.Second
	e.LastPollAt, e.ApprovedAt, e.ConsumedAt = nullUnix(lastPoll), nullUnix(approved), nullUnix(consumed)
	e.CreatedAt, e.ExpiresAt = fromUnix(created), fromUnix(expires)
	return e, nil
}

// CreateEnrollment stores a started enrollment. It refuses a device key
// that any machine ever held (ErrKeyKnown) and a network that already has
// maxPending unexpired pending enrollments (ErrTooManyPending), and reports
// a user-code collision as ErrCodeTaken so the caller can draw again.
func (d *DB) CreateEnrollment(ctx context.Context, e Enrollment, maxPending int, ev audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM machine_keys WHERE public_key = ?`,
			e.DevicePub).Scan(&n); err != nil {
			return err
		}
		if n > 0 {
			return ErrKeyKnown
		}
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM enrollments
			WHERE start_net = ? AND status = 'pending' AND expires_at > ?`,
			e.StartNet, unix(e.CreatedAt)).Scan(&n); err != nil {
			return err
		}
		if n >= maxPending {
			return ErrTooManyPending
		}
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM enrollments WHERE user_code_hash = ?`,
			e.UserCodeHash).Scan(&n); err != nil {
			return err
		}
		if n > 0 {
			return ErrCodeTaken
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO enrollments
			(id, device_code_hash, user_code_hash, device_pub, enroll_challenge, hint_hostname, hint_os,
			 hint_engine_version, start_ip, start_net, status, poll_interval, created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
			e.ID, e.DeviceCodeHash, e.UserCodeHash, e.DevicePub, e.EnrollChallenge, e.HintHostname,
			e.HintOS, e.HintEngineVersion, e.StartIP, e.StartNet, int64(e.PollInterval/time.Second), unix(e.CreatedAt),
			unix(e.ExpiresAt)); err != nil {
			return err
		}
		return insertAudit(ctx, tx, e.CreatedAt, ev)
	})
}

// PendingEnrollmentByUserCode returns the pending, unexpired enrollment
// with this user code hash.
func (d *DB) PendingEnrollmentByUserCode(ctx context.Context, userCodeHash []byte, now time.Time) (Enrollment, error) {
	return scanEnrollment(d.db.QueryRowContext(ctx, `SELECT `+enrollCols+` FROM enrollments
		WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?`, userCodeHash, unix(now)))
}

// EnrollmentByDeviceCode returns the enrollment for a device code hash, in
// any state.
func (d *DB) EnrollmentByDeviceCode(ctx context.Context, deviceCodeHash []byte) (Enrollment, error) {
	return scanEnrollment(d.db.QueryRowContext(ctx, `SELECT `+enrollCols+` FROM enrollments
		WHERE device_code_hash = ?`, deviceCodeHash))
}

// EnrollmentRetention is how long an expired enrollment is kept before the
// sweep deletes it (review 2, N5): long enough to read it back in an
// investigation, short enough that a start flood cannot grow the table, or
// the user-code collision check, without bound.
const EnrollmentRetention = 24 * time.Hour

// PruneEnrollments deletes enrollments that expired more than
// EnrollmentRetention before now, except one a machine was enrolled from.
func (d *DB) PruneEnrollments(ctx context.Context, now time.Time) (int64, error) {
	res, err := d.db.ExecContext(ctx, `DELETE FROM enrollments WHERE expires_at < ?
		AND id NOT IN (SELECT enrollment_id FROM machines)`, unix(now.Add(-EnrollmentRetention)))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// RecordPoll stores the time of an exchange poll and the interval the
// engine must now keep.
func (d *DB) RecordPoll(ctx context.Context, id string, now time.Time, interval time.Duration) error {
	_, err := d.db.ExecContext(ctx, `UPDATE enrollments SET last_poll_at = ?, poll_interval = ? WHERE id = ?`,
		unix(now), int64(interval/time.Second), id)
	return err
}

// Approval is what an approver decided.
type Approval struct {
	EnrollmentID      string
	TenantID          string
	ApproverUserID    string
	Alias             string
	ReplacesMachineID string
	Now               time.Time
}

// ApproveEnrollment moves a pending, unexpired enrollment to approved.
// Anything else is ErrConflict. A new machine's alias must be free in the
// tenant (aliasHolder: no active machine and no other approved new
// machine has it), else ErrAliasTaken; a replacement keeps the alias of
// the machine it replaces and is not checked.
func (d *DB) ApproveEnrollment(ctx context.Context, a Approval, ev audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		if a.ReplacesMachineID == "" {
			holder, err := aliasHolder(ctx, tx, a.TenantID, a.Alias, "", a.Now)
			if err != nil {
				return err
			}
			if holder != "" && holder != a.EnrollmentID {
				return ErrAliasTaken
			}
		}
		res, err := tx.ExecContext(ctx, `UPDATE enrollments SET status = 'approved', tenant_id = ?,
			approver_user_id = ?, alias = ?, replaces_machine_id = ?, approved_at = ?
			WHERE id = ? AND status = 'pending' AND expires_at > ?`,
			a.TenantID, a.ApproverUserID, a.Alias, nullStr(a.ReplacesMachineID), unix(a.Now),
			a.EnrollmentID, unix(a.Now))
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return ErrConflict
		}
		return insertAudit(ctx, tx, a.Now, ev)
	})
}

// DenyEnrollment marks an unconsumed enrollment denied.
func (d *DB) DenyEnrollment(ctx context.Context, id string, now time.Time, ev audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE enrollments SET status = 'denied', consumed_at = ?
			WHERE id = ? AND status IN ('pending', 'approved') AND consumed_at IS NULL`, unix(now), id)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return ErrConflict
		}
		return insertAudit(ctx, tx, now, ev)
	})
}

// consumeEnrollmentSQL is ADR-0002 §6's atomic consume. A variable only so
// that the N-09 test can replace it with an unconditional update and show
// that the unique key alone still yields one machine.
var consumeEnrollmentSQL = `UPDATE enrollments SET consumed_at = ?, status = 'confirmed'
	WHERE id = ? AND status = 'approved' AND consumed_at IS NULL AND expires_at > ?`

// Confirmation is the input of ConfirmEnrollment.
type Confirmation struct {
	EnrollmentID   string
	NewMachineID   string // used when the enrollment replaces nothing
	ContinuityHash []byte // hash of the continuity token returned to the engine
	Now            time.Time
}

// ConfirmEnrollment is the only step that creates a machine (§6). In one
// transaction it consumes the approved enrollment (exactly one row must
// change) and either inserts the machine or, for a replacement (§11),
// records the new key at key_version+1, marks the old key replaced, resets
// the continuity tokens to the new one and raises the machine's epoch.
func (d *DB) ConfirmEnrollment(ctx context.Context, c Confirmation, evs ...audit.Event) (Machine, error) {
	var m Machine
	err := d.tx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, consumeEnrollmentSQL, unix(c.Now), c.EnrollmentID, unix(c.Now))
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return ErrConflict
		}
		e, err := scanEnrollment(tx.QueryRowContext(ctx, `SELECT `+enrollCols+` FROM enrollments WHERE id = ?`,
			c.EnrollmentID))
		if err != nil {
			return err
		}
		// An approval stands only while its approver may act: one made before
		// `admin disallow` is not confirmed after it (review
		// signup-allowlist-1, S3). Checked here, in the consuming transaction.
		var active bool
		if err := tx.QueryRowContext(ctx, `SELECT status = 'active' FROM users WHERE id = ?`,
			e.ApproverUserID).Scan(&active); err != nil || !active {
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			return ErrApproverInactive
		}
		id := c.NewMachineID
		if e.ReplacesMachineID == "" {
			if _, err := tx.ExecContext(ctx, `INSERT INTO machines
				(id, tenant_id, owner_user_id, alias, public_key, key_version, status, policy_epoch,
				 continuity_cur_hash, enrollment_id, enrolled_at)
				VALUES (?, ?, ?, ?, ?, 1, 'active', 0, ?, ?, ?)`,
				id, e.TenantID, e.ApproverUserID, e.Alias, e.DevicePub, c.ContinuityHash, e.ID,
				unix(c.Now)); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO machine_keys (public_key, machine_id, key_version, state, added_at)
				VALUES (?, ?, 1, 'current', ?)`, e.DevicePub, id, unix(c.Now)); err != nil {
				return err
			}
		} else {
			id = e.ReplacesMachineID
			old, err := scanMachine(tx.QueryRowContext(ctx, `SELECT `+machineCols+` FROM machines
				WHERE id = ? AND tenant_id = ? AND status = 'active'`, id, e.TenantID))
			if err != nil {
				return err
			}
			kv := old.KeyVersion + 1
			if _, err := tx.ExecContext(ctx, `UPDATE machine_keys SET state = 'replaced'
				WHERE machine_id = ? AND state = 'current'`, id); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO machine_keys (public_key, machine_id, key_version, state, added_at)
				VALUES (?, ?, ?, 'current', ?)`, e.DevicePub, id, kv, unix(c.Now)); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE machines SET public_key = ?, key_version = ?,
				owner_user_id = ?, continuity_cur_hash = ?, continuity_pending_hash = NULL,
				policy_epoch = policy_epoch + 1, enrollment_id = ?, engine_version = '' WHERE id = ?`,
				e.DevicePub, kv, e.ApproverUserID, c.ContinuityHash, e.ID, id); err != nil {
				return err
			}
		}
		m, err = scanMachine(tx.QueryRowContext(ctx, `SELECT `+machineCols+` FROM machines WHERE id = ?`, id))
		if err != nil {
			return err
		}
		// The alias it has now, at its confirmation: what the machine
		// notices name it by, whatever it is renamed to later. A
		// re-keyed machine's alias may predate the label grammar: it is
		// recorded as none (the notice then shows the current alias)
		// rather than failing the re-key.
		for _, ev := range evs {
			ev.MachineID, ev.Alias = id, audit.RecordableAlias(m.Alias)
			if err := insertAudit(ctx, tx, c.Now, ev); err != nil {
				return err
			}
		}
		return nil
	})
	if isUniqueViolation(err) {
		return Machine{}, ErrConflict
	}
	return m, err
}

// ---- signing keys ----------------------------------------------------------

// SigningKey is permit-signing key metadata; the private key is in a file.
type SigningKey struct {
	KID         string
	PublicKey   []byte
	State       string
	CreatedAt   time.Time
	WithdrawnAt *time.Time
}

// SigningKeys returns every key ever recorded, oldest first.
func (d *DB) SigningKeys(ctx context.Context) ([]SigningKey, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT kid, public_key, state, created_at, withdrawn_at
		FROM signing_keys ORDER BY created_at, kid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []SigningKey
	for rows.Next() {
		var k SigningKey
		var created int64
		var withdrawn sql.NullInt64
		if err := rows.Scan(&k.KID, &k.PublicKey, &k.State, &created, &withdrawn); err != nil {
			return nil, err
		}
		k.CreatedAt, k.WithdrawnAt = fromUnix(created), nullUnix(withdrawn)
		out = append(out, k)
	}
	return out, rows.Err()
}

// ActivateSigningKey makes kid the one active permit-signing key. A kid
// recorded as withdrawn is refused (ErrKeyWithdrawn). Any other key still
// active is withdrawn, and then every machine's epoch is raised (§11:
// withdrawing a key raises the epoch everywhere), in the same transaction.
// It returns the kids it withdrew.
func (d *DB) ActivateSigningKey(ctx context.Context, kid string, pub []byte, now time.Time) ([]string, error) {
	var withdrawn []string
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var state string
		var existing []byte
		switch err := tx.QueryRowContext(ctx, `SELECT state, public_key FROM signing_keys WHERE kid = ?`,
			kid).Scan(&state, &existing); {
		case errors.Is(err, sql.ErrNoRows):
			if _, err := tx.ExecContext(ctx, `INSERT INTO signing_keys (kid, public_key, state, created_at)
				VALUES (?, ?, 'active', ?)`, kid, pub, unix(now)); err != nil {
				return err
			}
			if err := insertAudit(ctx, tx, now, audit.Event{Type: audit.SigningKeyActivated, KID: kid}); err != nil {
				return err
			}
		case err != nil:
			return err
		case state != "active":
			return ErrKeyWithdrawn
		case string(existing) != string(pub):
			return fmt.Errorf("store: signing key %q is recorded with another public key", kid)
		}
		rows, err := tx.QueryContext(ctx, `UPDATE signing_keys SET state = 'withdrawn', withdrawn_at = ?
			WHERE state = 'active' AND kid != ? RETURNING kid`, unix(now), kid)
		if err != nil {
			return err
		}
		for rows.Next() {
			var k string
			if err := rows.Scan(&k); err != nil {
				rows.Close()
				return err
			}
			withdrawn = append(withdrawn, k)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		if len(withdrawn) == 0 {
			return nil
		}
		if _, err := tx.ExecContext(ctx, `UPDATE machines SET policy_epoch = policy_epoch + 1`); err != nil {
			return err
		}
		for _, k := range withdrawn {
			if err := insertAudit(ctx, tx, now, audit.Event{Type: audit.SigningKeyWithdrawn, KID: k}); err != nil {
				return err
			}
		}
		return nil
	})
	return withdrawn, err
}
