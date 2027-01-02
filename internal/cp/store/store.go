// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// modernc.org/sqlite needs no cgo, so lem-control stays one static binary.
package store

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/httpx"
)

// ErrNotFound covers both "absent" and "not visible in this state" so callers
// cannot tell them apart by accident.
var (
	ErrNotFound         = errors.New("store: not found")
	ErrConflict         = errors.New("store: state changed")
	ErrKeyKnown         = errors.New("store: device key already recorded")
	ErrTooManyPending   = errors.New("store: too many pending")
	ErrCodeTaken        = errors.New("store: user code collision")
	ErrKeyWithdrawn     = errors.New("store: signing key was withdrawn")
	ErrNotInvited       = errors.New("store: no allowlist entry admits this identity")
	ErrApproverInactive = errors.New("store: the approver is no longer active")
	// An unknown identity whose verified email is a user's: nothing is created.
	ErrAccountExists = errors.New("store: another identity of a user has this verified email")
	ErrIdentityTaken = errors.New("store: the identity belongs to another user")
	ErrIssuerLinked  = errors.New("store: the user already has an identity at this issuer")
	ErrLastIdentity  = errors.New("store: a user keeps at least one identity")
	ErrNoEntryLeft   = errors.New("store: no identity left would have an allowlist entry")
)

type DB struct {
	db  *sql.DB
	now func() time.Time

	lockTurns turns
}

func (d *DB) SetClock(now func() time.Time) { d.now = now }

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
	// Switching a new file to WAL is not covered by the busy timeout, and another
	// process may be opening it, so a busy first contact is retried.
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
	// Six processes one after another, each waiting its busy timeout of ten seconds for a writer.
	checkpointWait = time.Minute
)

var slowLock = time.Second

func isBusy(err error) bool {
	var se *sqlite.Error
	if !errors.As(err, &se) {
		return false
	}
	c := se.Code() & 0xff
	return c == sqlite3.SQLITE_BUSY || c == sqlite3.SQLITE_LOCKED
}

func (d *DB) Close() error { return d.db.Close() }

func (d *DB) SQL() *sql.DB { return d.db }

func (d *DB) SchemaVersion(ctx context.Context) (int, error) {
	var v sql.NullInt64
	err := d.db.QueryRowContext(ctx, `SELECT max(version) FROM schema_migrations`).Scan(&v)
	return int(v.Int64), err
}

type execer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// Every write goes through here: BEGIN is immediate, so the time to BEGIN is the wait for the
// write lock, and the rest is the time it is held, the commit's sync included.
func (d *DB) tx(ctx context.Context, f func(*sql.Tx) error) (err error) {
	start := time.Now()
	tx, err := d.db.BeginTx(ctx, nil)
	got := time.Now()
	defer func() {
		if waited, held := got.Sub(start), time.Since(got); waited >= slowLock || held >= slowLock {
			slog.Warn("store: write lock slow", "op", writeOp(), "waited_ms", waited.Milliseconds(),
				"held_ms", held.Milliseconds(), "ok", err == nil)
		}
	}()
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint:errcheck // a no-op after Commit
	if err := f(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// A single statement that writes, in its own transaction so that it is timed like the rest.
func (d *DB) exec(ctx context.Context, query string, args ...any) (res sql.Result, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		res, err = tx.ExecContext(ctx, query, args...)
		return err
	})
	return res, err
}

// The exported method of DB the write was asked through: a name from the code, never data.
func writeOp() string {
	pc := make([]uintptr, 16)
	frames := runtime.CallersFrames(pc[:runtime.Callers(3, pc)])
	for {
		f, more := frames.Next()
		if _, name, ok := strings.Cut(f.Function, "/store.(*DB)."); ok && name != "" &&
			name[0] >= 'A' && name[0] <= 'Z' {
			name, _, _ = strings.Cut(name, ".")
			return name
		}
		if !more {
			return "unknown"
		}
	}
}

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

func unixPtr(t *time.Time) sql.NullInt64 {
	if t == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: unix(*t), Valid: true}
}

func nullStr(s string) sql.NullString { return sql.NullString{String: s, Valid: s != ""} }

func (d *DB) Record(ctx context.Context, e audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error { return insertAudit(ctx, tx, d.now(), e) })
}

func insertAudit(ctx context.Context, ex execer, at time.Time, e audit.Event) error {
	if err := e.Validate(); err != nil {
		return err
	}
	// The audit needs where a request came from, not who sent it: the network only.
	e.ClientIP = httpx.Network(e.ClientIP, 24, 48)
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

type AuditRecord struct {
	ID int64
	At time.Time
	audit.Event
}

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

// The email and name are display only and never link accounts.
type User struct {
	ID            string
	Issuer        string
	Subject       string
	Email         string
	EmailVerified bool
	DisplayName   string
	Status        string
	CreatedAt     time.Time
}

func (u User) Name() string {
	switch {
	case u.DisplayName != "":
		return u.DisplayName
	case len(u.Email) >= 3:
		return u.Email
	}
	return "Unnamed account"
}

func (u User) Active() bool { return u.Status == "active" }

type Tenant struct {
	ID         string
	Kind       string
	Name       string
	PersonalOf string
}

type Identity struct {
	Issuer        string
	Subject       string
	Email         string
	EmailVerified bool
	DisplayName   string
}

// An identity the allowlist refuses writes nothing: no user, no tenant, no binding.
func (d *DB) SignInUser(ctx context.Context, id Identity, adm Admission, newUserID, newTenantID, tenantName string, now time.Time) (u User, t Tenant, created bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		var uid string
		switch err := tx.QueryRowContext(ctx, `SELECT user_id FROM user_identities WHERE issuer = ? AND subject = ?`,
			id.Issuer, id.Subject).Scan(&uid); {
		case errors.Is(err, sql.ErrNoRows):
			// Checked before admission, so a refusal binds no allowlist entry either.
			if taken, err := verifiedEmailTaken(ctx, tx, id, adm); err != nil || taken {
				return cmp.Or(err, ErrAccountExists)
			}
		case err != nil:
			return err
		}
		entry, bound, err := admit(ctx, tx, id, adm, now)
		if err != nil {
			return err
		}
		if entry == "" && uid != "" {
			// An identity connected to a user is admitted by any entry of that user's.
			if entry, err = userEntry(ctx, tx, uid); err != nil {
				return err
			}
		}
		if entry == "" && !adm.Open {
			return ErrNotInvited
		}
		switch {
		case uid == "":
			created = true
			uid = newUserID
			if _, err := tx.ExecContext(ctx, `INSERT INTO users
				(id, issuer, subject, email, email_verified, display_name, status, created_at)
				VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
				uid, id.Issuer, id.Subject, id.Email, id.EmailVerified, id.DisplayName, unix(now)); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO user_identities
				(issuer, subject, user_id, email, email_verified, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
				id.Issuer, id.Subject, uid, id.Email, id.EmailVerified, unix(now)); err != nil {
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
		default:
			if _, err := tx.ExecContext(ctx, `UPDATE user_identities SET email = ?, email_verified = ?
				WHERE issuer = ? AND subject = ?`, id.Email, id.EmailVerified, id.Issuer, id.Subject); err != nil {
				return err
			}
			// The account shows its primary identity's details, whichever identity signs in.
			if _, err := tx.ExecContext(ctx, `UPDATE users SET email = ?, email_verified = ?, display_name = ?
				WHERE id = ? AND issuer = ? AND subject = ?`, id.Email, id.EmailVerified, id.DisplayName,
				uid, id.Issuer, id.Subject); err != nil {
				return err
			}
			// The status is never changed here: only `admin disallow` disables
			// and only `admin allow <provider> <issuer> <subject>` re-enables.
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

func (d *DB) PersonalTenant(ctx context.Context, userID string) (Tenant, error) {
	return personalTenant(ctx, d.db, userID)
}

func (d *DB) TenantByID(ctx context.Context, id string) (Tenant, error) {
	var t Tenant
	err := d.db.QueryRowContext(ctx, `SELECT id, kind, name, personal_of FROM tenants WHERE id = ?`,
		id).Scan(&t.ID, &t.Kind, &t.Name, &t.PersonalOf)
	if errors.Is(err, sql.ErrNoRows) {
		return Tenant{}, ErrNotFound
	}
	return t, err
}

func (d *DB) Role(ctx context.Context, tenantID, userID string) (string, error) {
	var role string
	err := d.db.QueryRowContext(ctx, `SELECT role FROM memberships WHERE tenant_id = ? AND user_id = ?`,
		tenantID, userID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return role, err
}

type LoginAttempt struct {
	CookieHash   []byte
	StateHash    []byte
	NonceHash    []byte
	PKCEVerifier string
	IssuerSlug   string
	ReturnTo     string
	StepUpSID    string
	LinkSID      string
	ClientNet    string
	CreatedAt    time.Time
	ExpiresAt    time.Time
}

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
			(cookie_hash, state_hash, nonce_hash, pkce_verifier, issuer_slug, return_to, step_up_sid, link_sid, client_net,
			 created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			a.CookieHash, a.StateHash, a.NonceHash, a.PKCEVerifier, a.IssuerSlug, a.ReturnTo,
			nullStr(a.StepUpSID), nullStr(a.LinkSID), a.ClientNet, now, unix(a.ExpiresAt))
		return err
	})
}

// Single use whatever the outcome.
func (d *DB) ConsumeLoginAttempt(ctx context.Context, cookieHash []byte, now time.Time) (LoginAttempt, error) {
	var a LoginAttempt
	var created, expires int64
	var stepUp, link sql.NullString
	err := d.tx(ctx, func(tx *sql.Tx) error {
		return tx.QueryRowContext(ctx, `DELETE FROM login_attempts WHERE cookie_hash = ?
		RETURNING cookie_hash, state_hash, nonce_hash, pkce_verifier, issuer_slug, return_to, step_up_sid, link_sid, client_net,
			created_at, expires_at`,
			cookieHash).Scan(&a.CookieHash, &a.StateHash, &a.NonceHash, &a.PKCEVerifier, &a.IssuerSlug,
			&a.ReturnTo, &stepUp, &link, &a.ClientNet, &created, &expires)
	})
	if errors.Is(err, sql.ErrNoRows) {
		return LoginAttempt{}, ErrNotFound
	}
	if err != nil {
		return LoginAttempt{}, err
	}
	a.StepUpSID, a.LinkSID, a.CreatedAt, a.ExpiresAt = stepUp.String, link.String, fromUnix(created), fromUnix(expires)
	if !now.Before(a.ExpiresAt) {
		return LoginAttempt{}, ErrNotFound
	}
	return a, nil
}

// The cookie value itself is never stored; SID is the independent id permits carry.
type Session struct {
	SID              string
	UserID           string
	AuthTime         *time.Time
	LastAuthAt       time.Time
	CreatedAt        time.Time
	LastSeenAt       time.Time
	IdleExpiresAt    time.Time
	AbsoluteExpireAt time.Time
	CreatedNetwork   string
	CreatedAgent     string
	// The issuer of the identity that signed in.
	Issuer string
	// The browser is not one the person trusts.
	Short bool
	// Until when they can say that they do. Only a step-up sets it, and an answer clears it.
	TrustUntil *time.Time
	Untrusts   int64
}

func (d *DB) CreateSession(ctx context.Context, tokenHash []byte, s Session, e audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO sessions
			(token_hash, sid, user_id, auth_time, last_auth_at, created_at, last_seen_at, idle_expires_at,
			 absolute_expires_at, created_network, created_agent, issuer, short, trust_until)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			tokenHash, s.SID, s.UserID, unixPtr(s.AuthTime), unix(s.LastAuthAt), unix(s.CreatedAt), unix(s.LastSeenAt),
			unix(s.IdleExpiresAt), unix(s.AbsoluteExpireAt), s.CreatedNetwork, s.CreatedAgent, s.Issuer, s.Short, unixPtr(s.TrustUntil)); err != nil {
			return err
		}
		return insertAudit(ctx, tx, s.CreatedAt, e)
	})
}

const sessionCols = `sid, user_id, auth_time, last_auth_at, created_at, last_seen_at, idle_expires_at,
	absolute_expires_at, created_network, created_agent, issuer, short, trust_until, untrusts`

func scanSession(row rowScanner) (Session, error) {
	var s Session
	var authTime, trust sql.NullInt64
	var lastAuth, created, seen, idle, abs int64
	err := row.Scan(&s.SID, &s.UserID, &authTime, &lastAuth, &created, &seen, &idle, &abs,
		&s.CreatedNetwork, &s.CreatedAgent, &s.Issuer, &s.Short, &trust, &s.Untrusts)
	if errors.Is(err, sql.ErrNoRows) {
		return Session{}, ErrNotFound
	}
	if err != nil {
		return Session{}, err
	}
	s.AuthTime, s.LastAuthAt, s.TrustUntil = nullUnix(authTime), fromUnix(lastAuth), nullUnix(trust)
	s.CreatedAt, s.LastSeenAt = fromUnix(created), fromUnix(seen)
	s.IdleExpiresAt, s.AbsoluteExpireAt = fromUnix(idle), fromUnix(abs)
	return s, nil
}

const liveSessionQuery = `SELECT ` + sessionCols + ` FROM sessions
	WHERE token_hash = ? AND revoked_at IS NULL AND idle_expires_at > ? AND absolute_expires_at > ?`

func (d *DB) LiveSession(ctx context.Context, tokenHash []byte, now time.Time) (Session, error) {
	return scanSession(d.db.QueryRowContext(ctx, liveSessionQuery, tokenHash, unix(now), unix(now)))
}

func (d *DB) LiveSessionBySID(ctx context.Context, sid string, now time.Time) (Session, error) {
	return scanSession(d.db.QueryRowContext(ctx, `SELECT `+sessionCols+` FROM sessions
		WHERE sid = ? AND revoked_at IS NULL AND idle_expires_at > ? AND absolute_expires_at > ?`,
		sid, unix(now), unix(now)))
}

func (d *DB) TouchSession(ctx context.Context, sid string, now time.Time, idle time.Duration) error {
	_, err := d.exec(ctx, `UPDATE sessions SET last_seen_at = ?,
		idle_expires_at = min(?, absolute_expires_at) WHERE sid = ? AND revoked_at IS NULL`,
		unix(now), unix(now.Add(idle)), sid)
	return err
}

// TrustSession makes the session long, its limits counted from the step-up that allows it: only one
// sets trust_until. The longer life goes to a new cookie, not to a copy of the old one. A long session
// is refused: a copy of its cookie would gain the new one, and the browser it was copied from would be
// signed out.
func (d *DB) TrustSession(ctx context.Context, tokenHash, newTokenHash []byte, now time.Time, idle, absolute time.Duration, e audit.Event) (Session, error) {
	var s Session
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var err error
		s, err = scanSession(tx.QueryRowContext(ctx, `UPDATE sessions SET short = 0, trust_until = NULL, token_hash = ?1,
			idle_expires_at = min(?2, last_auth_at + ?3), absolute_expires_at = last_auth_at + ?3
			WHERE token_hash = ?4 AND revoked_at IS NULL AND idle_expires_at > ?5 AND absolute_expires_at > ?5
				AND short AND trust_until > ?5 AND last_auth_at <= ?5 RETURNING `+sessionCols,
			newTokenHash, unix(now.Add(idle)), int64(absolute/time.Second), tokenHash, unix(now)))
		if err != nil {
			return err
		}
		e.SessionSID, e.ActorID = s.SID, s.UserID
		return insertAudit(ctx, tx, now, e)
	})
	return s, err
}

// TrustGivenSQL reads through audit_events_tenant_type_at: an answer about trust is of no tenant.
const TrustGivenSQL = `SELECT EXISTS (SELECT 1 FROM audit_events
	WHERE tenant_id IS NULL AND type = ? AND at BETWEEN ? AND ? AND session_sid = ?)`

// TrustGiven is whether the session's person said within that time that they trust its browser. A session
// from before they were asked is long and never was: only the record of the answer tells it apart.
func (d *DB) TrustGiven(ctx context.Context, sid string, from, to time.Time) (bool, error) {
	var given bool
	err := d.db.QueryRowContext(ctx, TrustGivenSQL, string(audit.SessionTrusted), unix(from), unix(to), sid).Scan(&given)
	return given, err
}

// UntrustSession makes the session short and ends its tabs, those still being opened included. One that
// answers nothing is not recorded: nothing limits how often it is asked.
func (d *DB) UntrustSession(ctx context.Context, tokenHash []byte, now time.Time, absolute time.Duration, e audit.Event) (Session, []TabSession, error) {
	var s Session
	var tabs []TabSession
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var err error
		s, err = scanSession(tx.QueryRowContext(ctx, liveSessionQuery, tokenHash, unix(now), unix(now)))
		if err != nil {
			return err
		}
		if tabs, err = d.endTabsWhere(ctx, tx, `parent_sid = ?`, TabSignedOut, now, s.SID); err != nil {
			return err
		}
		if err := endTabsOfSessions(ctx, tx, now, map[string]string{s.SID: TabSignedOut}); err != nil {
			return err
		}
		answers := !s.Short || s.TrustUntil != nil
		s, err = scanSession(tx.QueryRowContext(ctx, `UPDATE sessions SET short = 1, trust_until = NULL, untrusts = untrusts + 1,
			idle_expires_at = min(idle_expires_at, ?1), absolute_expires_at = min(absolute_expires_at, ?1)
			WHERE sid = ?2 RETURNING `+sessionCols, unix(now.Add(absolute)), s.SID))
		if err != nil || !answers {
			return err
		}
		e.SessionSID, e.ActorID = s.SID, s.UserID
		return insertAudit(ctx, tx, now, e)
	})
	if err != nil {
		return Session{}, nil, err
	}
	return s, tabs, nil
}

// A new cookie hash stops the old cookie; the sid is kept because leases are tied to it.
func (d *DB) StepUpSession(ctx context.Context, sid string, newTokenHash []byte, authTime *time.Time, now, trustUntil time.Time, e audit.Event) (Session, error) {
	var s Session
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var err error
		s, err = scanSession(tx.QueryRowContext(ctx, `UPDATE sessions SET last_auth_at = ?, auth_time = ?, token_hash = ?,
			trust_until = ?
			WHERE sid = ? AND revoked_at IS NULL RETURNING `+sessionCols, unix(now), unixPtr(authTime), newTokenHash, unix(trustUntil), sid))
		if err != nil {
			return err
		}
		return insertAudit(ctx, tx, now, e)
	})
	return s, err
}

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

func (d *DB) RevokeUserSessions(ctx context.Context, userID string, now time.Time, e audit.Event) ([]Session, error) {
	var out []Session
	err := d.tx(ctx, func(tx *sql.Tx) (err error) {
		out, err = revokeSessionsBut(ctx, tx, userID, "", now, e)
		return err
	})
	return out, err
}

// Set by tests only: runs between RevokeOtherSessions' check and its write.
var othersRace func()

// RevokeOtherSessions ends every live session of the user but keep, or none and ErrNotFound when keep
// is not a live one of theirs: a request that was let in just before its own session was ended must
// not end the session that ended it.
func (d *DB) RevokeOtherSessions(ctx context.Context, userID, keep string, now time.Time, e audit.Event) ([]Session, error) {
	var out []Session
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var live int
		err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE sid = ? AND user_id = ? AND revoked_at IS NULL
			AND idle_expires_at > ? AND absolute_expires_at > ?`, keep, userID, unix(now), unix(now)).Scan(&live)
		if err != nil {
			return err
		}
		if live != 1 {
			return ErrNotFound
		}
		if othersRace != nil {
			othersRace()
		}
		out, err = revokeSessionsBut(ctx, tx, userID, keep, now, e)
		return err
	})
	return out, err
}

func revokeSessionsBut(ctx context.Context, tx *sql.Tx, userID, keep string, now time.Time, e audit.Event) ([]Session, error) {
	rows, err := tx.QueryContext(ctx, `UPDATE sessions SET revoked_at = ?
		WHERE user_id = ? AND sid <> ? AND revoked_at IS NULL RETURNING `+sessionCols, unix(now), userID, keep)
	if err != nil {
		return nil, err
	}
	var out []Session
	for rows.Next() {
		s, err := scanSession(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, s)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	tabs := map[string]string{}
	for _, s := range out {
		ev := e
		ev.SessionSID, ev.ActorID = s.SID, s.UserID
		if err := insertAudit(ctx, tx, now, ev); err != nil {
			return nil, err
		}
		tabs[s.SID] = TabSignedOut
	}
	return out, endTabsOfSessions(ctx, tx, now, tabs)
}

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
	EngineVersion         string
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

type MachineDirectory interface {
	MachineByID(ctx context.Context, id string) (Machine, error)
	MachineByPublicKey(ctx context.Context, pub []byte) (Machine, error)
	MachinesByTenant(ctx context.Context, tenantID string) ([]Machine, error)
}

var (
	_ MachineDirectory = (*DB)(nil)
	_ audit.Recorder   = (*DB)(nil)
)

func (d *DB) MachineByID(ctx context.Context, id string) (Machine, error) {
	return scanMachine(d.db.QueryRowContext(ctx, `SELECT `+machineCols+` FROM machines WHERE id = ?`, id))
}

func (d *DB) MachineByPublicKey(ctx context.Context, pub []byte) (Machine, error) {
	return scanMachine(d.db.QueryRowContext(ctx, `SELECT `+machineCols+` FROM machines WHERE public_key = ?`, pub))
}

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

var ErrMachineSeen = errors.New("store: machine seen since")

// Its keys stay recorded, so they are refused at authentication and at any later
// enrollment start.
func (d *DB) RevokeMachine(ctx context.Context, id string, now time.Time, ev audit.Event) (changed bool, err error) {
	return d.revokeMachine(ctx, id, nil, now, ev)
}

// RevokeUnseenMachine is refused with ErrMachineSeen while an active machine is online or once it was
// seen after lastSeen. online is asked with the write lock held: a machine is online before its hello
// is recorded, and that write may be waiting for the same lock.
func (d *DB) RevokeUnseenMachine(ctx context.Context, id string, lastSeen time.Time, online func() bool, now time.Time, ev audit.Event) (changed bool, err error) {
	return d.revokeMachine(ctx, id, func(tx *sql.Tx) (seen bool, err error) {
		if online() {
			return true, nil
		}
		err = tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM machines
			WHERE id = ? AND status = 'active' AND last_seen_at > ?)`, id, unix(lastSeen)).Scan(&seen)
		return seen, err
	}, now, ev)
}

func (d *DB) revokeMachine(ctx context.Context, id string, seenSince func(*sql.Tx) (bool, error), now time.Time, ev audit.Event) (changed bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		if seenSince != nil {
			seen, err := seenSince(tx)
			if err != nil {
				return err
			}
			if seen {
				return ErrMachineSeen
			}
		}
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
		if err := dropWraps(ctx, tx, id, now); err != nil {
			return err
		}
		if err := dropLockMachine(ctx, tx, id); err != nil {
			return err
		}
		if err := machineGone(ctx, tx, id, now); err != nil {
			return err
		}
		ev.MachineID = id
		return insertAudit(ctx, tx, now, ev)
	})
	return changed, err
}

// The audit reason of a removal the machine itself asked for.
const RemovedByMachine = "machine"

const removedByThemselvesSQL = `SELECT machine_id FROM audit_events
	WHERE tenant_id = ? AND type = ? AND reason = ?`

// The account's machines that removed themselves.
func (d *DB) MachinesRemovedByThemselves(ctx context.Context, tenantID string) (map[string]bool, error) {
	rows, err := d.db.QueryContext(ctx, removedByThemselvesSQL, tenantID, string(audit.MachineRevoked), RemovedByMachine)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}

var ErrAliasTaken = errors.New("store: alias taken")

// The rule the engine applies to terminal and app names.
func SameAlias(a, b string) bool {
	return strings.EqualFold(strings.TrimSpace(a), strings.TrimSpace(b))
}

// An approved, unconfirmed new machine holds its name too: confirming inserts it
// without another look. Run it in the transaction that writes the alias: _txlock=immediate
// makes the check and the write one step for every other writer.
func aliasHolder(ctx context.Context, tx *sql.Tx, tenantID, alias, except string, now time.Time) (string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, alias FROM machines WHERE tenant_id = ? AND status = 'active' AND id != ?
		UNION ALL SELECT id, alias FROM enrollments WHERE tenant_id = ? AND status = 'approved'
			AND consumed_at IS NULL AND expires_at > ? AND alias IS NOT NULL`,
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

type MachineNotice struct {
	Seq          int64
	MachineID    string
	Alias        string
	CurrentAlias string
	At           time.Time
	Rekeyed      bool
	ApproverIP   string
}

// Reads only the window through audit_events_tenant_type_at, so /v1/me never walks
// a tenant's whole audit history.
var machineNoticesSQL = `SELECT c.id, c.machine_id, coalesce(c.alias, m.alias), m.alias, c.at,
	EXISTS (SELECT 1 FROM audit_events k WHERE k.tenant_id = c.tenant_id
		AND k.type = 'machine.key_replaced' AND k.at = c.at AND k.enrollment_id = c.enrollment_id),
	coalesce((SELECT a.client_ip FROM audit_events a WHERE a.tenant_id = c.tenant_id
		AND a.type = 'enrollment.approved' AND a.at <= c.at AND a.enrollment_id = c.enrollment_id
		ORDER BY a.at DESC LIMIT 1), '')
	FROM audit_events c JOIN machines m ON m.id = c.machine_id
	WHERE c.tenant_id = ? AND c.type = 'machine.enrolled' AND c.at >= ? AND c.id > ?
	ORDER BY c.at DESC, c.id DESC LIMIT ?`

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

func (d *DB) NoticesSeen(ctx context.Context, userID string) (int64, error) {
	var seq int64
	err := d.db.QueryRowContext(ctx, `SELECT notices_seen_id FROM users WHERE id = ?`, userID).Scan(&seq)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrNotFound
	}
	return seq, err
}

// seq is bounded by the newest confirmation, so an acknowledgement never covers one
// that did not exist yet; it only moves forward.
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

func (d *DB) KeyEverRecorded(ctx context.Context, pub []byte) (bool, error) {
	var n int
	err := d.db.QueryRowContext(ctx, `SELECT count(*) FROM machine_keys WHERE public_key = ?`, pub).Scan(&n)
	return n > 0, err
}

const (
	EnrollPending   = "pending"
	EnrollApproved  = "approved"
	EnrollConfirmed = "confirmed"
	EnrollDenied    = "denied"
)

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
	PollInterval      time.Duration
	LastPollAt        *time.Time
	CreatedAt         time.Time
	ExpiresAt         time.Time
	ApprovedAt        *time.Time
	ConsumedAt        *time.Time
}

const enrollCols = `id, device_code_hash, user_code_hash, device_pub, enroll_challenge, hint_hostname,
	hint_os, hint_engine_version, start_ip, start_net, status, coalesce(tenant_id,''), coalesce(approver_user_id,''),
	coalesce(alias,''), poll_interval, last_poll_at, created_at,
	expires_at, approved_at, consumed_at`

func scanEnrollment(row *sql.Row) (Enrollment, error) {
	var e Enrollment
	var interval, created, expires int64
	var lastPoll, approved, consumed sql.NullInt64
	err := row.Scan(&e.ID, &e.DeviceCodeHash, &e.UserCodeHash, &e.DevicePub, &e.EnrollChallenge,
		&e.HintHostname, &e.HintOS, &e.HintEngineVersion, &e.StartIP, &e.StartNet, &e.Status, &e.TenantID,
		&e.ApproverUserID, &e.Alias, &interval, &lastPoll, &created, &expires,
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

// ErrCodeTaken lets the caller draw again.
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

func (d *DB) PendingEnrollmentByUserCode(ctx context.Context, userCodeHash []byte, now time.Time) (Enrollment, error) {
	return scanEnrollment(d.db.QueryRowContext(ctx, `SELECT `+enrollCols+` FROM enrollments
		WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?`, userCodeHash, unix(now)))
}

func (d *DB) EnrollmentByDeviceCode(ctx context.Context, deviceCodeHash []byte) (Enrollment, error) {
	return scanEnrollment(d.db.QueryRowContext(ctx, `SELECT `+enrollCols+` FROM enrollments
		WHERE device_code_hash = ?`, deviceCodeHash))
}

// Short enough that a start flood cannot grow the table, or the user-code
// collision check, without bound.
const EnrollmentRetention = 24 * time.Hour

func (d *DB) PruneEnrollments(ctx context.Context, now time.Time) (int64, error) {
	res, err := d.exec(ctx, `DELETE FROM enrollments WHERE expires_at < ?
		AND id NOT IN (SELECT enrollment_id FROM machines)`, unix(now.Add(-EnrollmentRetention)))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (d *DB) RecordPoll(ctx context.Context, id string, now time.Time, interval time.Duration) error {
	_, err := d.exec(ctx, `UPDATE enrollments SET last_poll_at = ?, poll_interval = ? WHERE id = ?`,
		unix(now), int64(interval/time.Second), id)
	return err
}

type Approval struct {
	EnrollmentID   string
	TenantID       string
	ApproverUserID string
	Alias          string
	Now            time.Time
}

func (d *DB) ApproveEnrollment(ctx context.Context, a Approval, ev audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		holder, err := aliasHolder(ctx, tx, a.TenantID, a.Alias, "", a.Now)
		if err != nil {
			return err
		}
		if holder != "" && holder != a.EnrollmentID {
			return ErrAliasTaken
		}
		res, err := tx.ExecContext(ctx, `UPDATE enrollments SET status = 'approved', tenant_id = ?,
			approver_user_id = ?, alias = ?, approved_at = ?
			WHERE id = ? AND status = 'pending' AND expires_at > ?`,
			a.TenantID, a.ApproverUserID, a.Alias, unix(a.Now),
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

func (d *DB) DenyEnrollment(ctx context.Context, id string, now time.Time, ev audit.Event) error {
	return d.tx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE enrollments SET status = 'denied', consumed_at = ?,
			hint_hostname = '', start_ip = ''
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

// A variable only so that TestConcurrentConfirm can replace it and show that the
// unique key alone still yields one machine. The hostname and address served only
// the approval page; a confirmed row is kept for good, so they go here.
var consumeEnrollmentSQL = `UPDATE enrollments SET consumed_at = ?, status = 'confirmed',
	hint_hostname = '', start_ip = ''
	WHERE id = ? AND status = 'approved' AND consumed_at IS NULL AND expires_at > ?`

type Confirmation struct {
	EnrollmentID   string
	NewMachineID   string
	ContinuityHash []byte
	Now            time.Time
}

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
		// An approval made before `admin disallow` is not confirmed after it; checked in
		// the consuming transaction.
		var active bool
		if err := tx.QueryRowContext(ctx, `SELECT status = 'active' FROM users WHERE id = ?`,
			e.ApproverUserID).Scan(&active); err != nil || !active {
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			return ErrApproverInactive
		}
		id := c.NewMachineID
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
		m, err = scanMachine(tx.QueryRowContext(ctx, `SELECT `+machineCols+` FROM machines WHERE id = ?`, id))
		if err != nil {
			return err
		}
		for _, ev := range evs {
			ev.MachineID, ev.Alias = id, m.Alias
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

type SigningKey struct {
	KID         string
	PublicKey   []byte
	State       string
	CreatedAt   time.Time
	WithdrawnAt *time.Time
}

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

// Withdrawing a key raises every machine's epoch in the same transaction.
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
