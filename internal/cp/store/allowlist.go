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
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
)

// The admin commands write from another process: every write here is one
// immediate transaction, so they queue behind the server's (busy_timeout).

type Admission struct {
	// Admission never changes a user's status: a disabled user is refused
	// whatever matches.
	Open bool
	// Only then can an email entry match.
	EmailTrusted bool
}

// ASCII lower-casing only: Unicode case mapping would turn characters such as
// the Kelvin sign into ASCII letters.
func NormalEmail(s string) string {
	b := []byte(s)
	for i, c := range b {
		if 'A' <= c && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}

// The condition on subject makes two concurrent first sign-ins bind it once.
// A variable so that a test build can plant its removal.
var bindEmailSQL = `UPDATE allowlist SET subject = ?, bound_at = ?
	WHERE issuer = ? AND email = ? AND subject IS NULL RETURNING id`

func admit(ctx context.Context, tx *sql.Tx, id Identity, adm Admission, now time.Time) (entry string, bound bool, err error) {
	err = tx.QueryRowContext(ctx, `SELECT id FROM allowlist WHERE issuer = ? AND subject = ?`,
		id.Issuer, id.Subject).Scan(&entry)
	switch {
	case err == nil:
		return entry, false, nil
	case !errors.Is(err, sql.ErrNoRows):
		return "", false, err
	}
	// Only at the entry's issuer, if trusted, and only for an address it verified.
	if !adm.EmailTrusted || !id.EmailVerified || id.Email == "" {
		return "", false, nil
	}
	// Never to a disabled user: a leftover entry would undo the disallow.
	var disabled bool
	switch err := tx.QueryRowContext(ctx, `SELECT status != 'active' FROM users WHERE issuer = ? AND subject = ?`,
		id.Issuer, id.Subject).Scan(&disabled); {
	case errors.Is(err, sql.ErrNoRows):
	case err != nil:
		return "", false, err
	case disabled:
		return "", false, nil
	}
	err = tx.QueryRowContext(ctx, bindEmailSQL, id.Subject, unix(now), id.Issuer, NormalEmail(id.Email)).Scan(&entry)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return entry, true, nil
}

type AllowEntry struct {
	ID         string
	Issuer     string
	Email      string
	Subject    string
	CreatedAt  time.Time
	BoundAt    *time.Time
	UserID     string
	UserStatus string
}

const allowCols = `a.id, a.issuer, coalesce(a.email,''), coalesce(a.subject,''), a.created_at, a.bound_at,
	coalesce(u.id,''), coalesce(u.status,'')`

const allowFrom = `FROM allowlist a LEFT JOIN users u ON u.issuer = a.issuer AND u.subject = a.subject`

func scanAllow(row rowScanner) (AllowEntry, error) {
	var e AllowEntry
	var created int64
	var bound sql.NullInt64
	err := row.Scan(&e.ID, &e.Issuer, &e.Email, &e.Subject, &created, &bound, &e.UserID, &e.UserStatus)
	if errors.Is(err, sql.ErrNoRows) {
		return AllowEntry{}, ErrNotFound
	}
	e.CreatedAt, e.BoundAt = fromUnix(created), nullUnix(bound)
	return e, err
}

// An email entry never re-enables a user.
func (d *DB) AddAllowEntry(ctx context.Context, e AllowEntry, now time.Time) (got AllowEntry, added, enabled bool, err error) {
	if (e.Email == "") == (e.Subject == "") || e.Issuer == "" || e.ID == "" {
		return AllowEntry{}, false, false, errors.New("store: an entry has an issuer and either an email or a subject")
	}
	e.Email = NormalEmail(e.Email)
	err = d.tx(ctx, func(tx *sql.Tx) error {
		if e.Subject != "" {
			var uid string
			switch err := tx.QueryRowContext(ctx, `UPDATE users SET status = 'active'
				WHERE issuer = ? AND subject = ? AND status != 'active' RETURNING id`, e.Issuer, e.Subject).Scan(&uid); {
			case errors.Is(err, sql.ErrNoRows):
			case err != nil:
				return err
			default:
				enabled = true
				if err := insertAudit(ctx, tx, now, audit.Event{Type: audit.UserEnabled, ActorID: uid, Reason: "admin"}); err != nil {
					return err
				}
			}
		}
		col, val, reason := "a.subject", e.Subject, "subject"
		if e.Email != "" {
			col, val, reason = "a.email", e.Email, "email"
		}
		got, err = scanAllow(tx.QueryRowContext(ctx, `SELECT `+allowCols+` `+allowFrom+`
			WHERE a.issuer = ? AND `+col+` = ?`, e.Issuer, val))
		if err == nil || !errors.Is(err, ErrNotFound) {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO allowlist (id, issuer, email, subject, created_at)
			VALUES (?, ?, ?, ?, ?)`, e.ID, e.Issuer, nullStr(e.Email), nullStr(e.Subject), unix(now)); err != nil {
			return err
		}
		if err := insertAudit(ctx, tx, now, audit.Event{Type: audit.AllowlistAdded, Entry: e.ID, Reason: reason}); err != nil {
			return err
		}
		added = true
		got, err = scanAllow(tx.QueryRowContext(ctx, `SELECT `+allowCols+` `+allowFrom+` WHERE a.id = ?`, e.ID))
		return err
	})
	return got, added, enabled, err
}

type Disallowed struct {
	Entries   []string
	UserID    string
	Disabled  bool
	SameEmail []User
}

func (d *DB) RemoveAllow(ctx context.Context, issuer, email, subject string, now time.Time) (Disallowed, error) {
	if (email == "") == (subject == "") || issuer == "" {
		return Disallowed{}, errors.New("store: an identity is an issuer and either an email or a subject")
	}
	var out Disallowed
	err := d.tx(ctx, func(tx *sql.Tx) error {
		q, arg := `DELETE FROM allowlist WHERE issuer = ? AND subject = ? RETURNING id, coalesce(subject,'')`, subject
		if email != "" {
			q, arg = `DELETE FROM allowlist WHERE issuer = ? AND email = ? RETURNING id, coalesce(subject,'')`, NormalEmail(email)
		}
		rows, err := tx.QueryContext(ctx, q, issuer, arg)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id, sub string
			if err := rows.Scan(&id, &sub); err != nil {
				rows.Close()
				return err
			}
			out.Entries = append(out.Entries, id)
			if subject == "" {
				subject = sub
			}
		}
		if err := rows.Close(); err != nil {
			return err
		}
		for _, id := range out.Entries {
			if err := insertAudit(ctx, tx, now, audit.Event{Type: audit.AllowlistRemoved, Entry: id}); err != nil {
				return err
			}
		}
		if subject != "" {
			var status string
			switch err := tx.QueryRowContext(ctx, `SELECT id, status FROM users WHERE issuer = ? AND subject = ?`,
				issuer, subject).Scan(&out.UserID, &status); {
			case errors.Is(err, sql.ErrNoRows):
			case err != nil:
				return err
			case status == "active":
				if _, err := tx.ExecContext(ctx, `UPDATE users SET status = 'disabled' WHERE id = ?`, out.UserID); err != nil {
					return err
				}
				out.Disabled = true
				if err := insertAudit(ctx, tx, now, audit.Event{Type: audit.UserDisabled, ActorID: out.UserID, Reason: "admin"}); err != nil {
					return err
				}
			}
		}
		// Display only, never a match.
		if email != "" && out.UserID == "" {
			rows, err := tx.QueryContext(ctx, `SELECT `+userCols+` FROM users WHERE issuer = ? AND lower(email) = ?
				ORDER BY created_at, id`, issuer, NormalEmail(email))
			if err != nil {
				return err
			}
			for rows.Next() {
				var u User
				var created int64
				if err := rows.Scan(&u.ID, &u.Issuer, &u.Subject, &u.Email, &u.EmailVerified, &u.DisplayName, &u.Status, &created); err != nil {
					rows.Close()
					return err
				}
				u.CreatedAt = fromUnix(created)
				out.SameEmail = append(out.SameEmail, u)
			}
			if err := rows.Close(); err != nil {
				return err
			}
		}
		if len(out.Entries) == 0 && out.UserID == "" {
			return ErrNotFound
		}
		return nil
	})
	return out, err
}

func (d *DB) Allowlist(ctx context.Context) ([]AllowEntry, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT `+allowCols+` `+allowFrom+` ORDER BY a.created_at, a.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []AllowEntry
	for rows.Next() {
		e, err := scanAllow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func (d *DB) UsersWithoutEntry(ctx context.Context) ([]User, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT `+userCols+` FROM users u WHERE NOT EXISTS
		(SELECT 1 FROM allowlist a WHERE a.issuer = u.issuer AND a.subject = u.subject)
		ORDER BY created_at, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []User
	for rows.Next() {
		var u User
		var created int64
		if err := rows.Scan(&u.ID, &u.Issuer, &u.Subject, &u.Email, &u.EmailVerified, &u.DisplayName, &u.Status, &created); err != nil {
			return nil, err
		}
		u.CreatedAt = fromUnix(created)
		out = append(out, u)
	}
	return out, rows.Err()
}

// A variable so that the bound's test can plant its removal.
var trimRefusalsSQL = `DELETE FROM audit_events WHERE type = 'signup.refused' AND id <=
	(SELECT id FROM audit_events WHERE type = 'signup.refused' ORDER BY id DESC LIMIT 1 OFFSET ?)`

// Any account at a provider can cause one, so they are trimmed.
func (d *DB) RecordSignUpRefused(ctx context.Context, e audit.Event, keep int) error {
	if e.Type != audit.SignUpRefused || keep < 1 {
		return errors.New("store: RecordSignUpRefused records signup.refused events, keeping at least one")
	}
	return d.tx(ctx, func(tx *sql.Tx) error {
		if err := insertAudit(ctx, tx, d.now(), e); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, trimRefusalsSQL, keep)
		return err
	})
}

func (d *DB) RevokeAllSessions(ctx context.Context, now time.Time, e audit.Event) (int, error) {
	n := 0
	err := d.tx(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL
			RETURNING sid, user_id`, unix(now))
		if err != nil {
			return err
		}
		var evs []audit.Event
		for rows.Next() {
			ev := e
			if err := rows.Scan(&ev.SessionSID, &ev.ActorID); err != nil {
				rows.Close()
				return err
			}
			evs = append(evs, ev)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		tabs := map[string]string{}
		for _, ev := range evs {
			if err := insertAudit(ctx, tx, now, ev); err != nil {
				return err
			}
			tabs[ev.SessionSID] = TabSignedOut
		}
		if err := endTabsOfSessions(ctx, tx, now, tabs); err != nil {
			return err
		}
		n = len(evs)
		return nil
	})
	return n, err
}

func (d *DB) RaiseEpochs(ctx context.Context, by int64, now time.Time) (int, error) {
	if by < 1 {
		return 0, errors.New("store: epochs rise by at least 1")
	}
	n := 0
	err := d.tx(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `UPDATE machines SET policy_epoch = policy_epoch + ? RETURNING id, tenant_id`, by)
		if err != nil {
			return err
		}
		var evs []audit.Event
		for rows.Next() {
			ev := audit.Event{Type: audit.EpochRaised, Reason: "admin"}
			if err := rows.Scan(&ev.MachineID, &ev.TenantID); err != nil {
				rows.Close()
				return err
			}
			evs = append(evs, ev)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		for _, ev := range evs {
			if err := insertAudit(ctx, tx, now, ev); err != nil {
				return err
			}
		}
		n = len(evs)
		return nil
	})
	return n, err
}
