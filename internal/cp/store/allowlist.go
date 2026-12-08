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

// The sign-up allowlist (ADR-0006 §7.2, R-2; ADR-0007 §3.1) and the other
// writes of `lem-control admin`. The commands run beside the server, in
// another process, against the same file: every write here is one
// immediate transaction, so they queue behind the server's (busy_timeout).

// Admission is how SignInUser decides whether an identity may sign in.
type Admission struct {
	// Open admits an identity that no entry matches (signup: "open"). The
	// entries are consulted either way, so a first match binds an email
	// entry. Admission never changes a user's status: a disabled user's
	// sign-in is refused whatever matches.
	Open bool
	// EmailTrusted is the issuer's email_verified_trusted. Only then can an
	// email entry match, and only an email the issuer says it verified.
	EmailTrusted bool
}

// NormalEmail is the form email entries are kept and compared in: ASCII
// letters in lower case, nothing else changed. No Unicode case mapping,
// which would turn characters such as the Kelvin sign into ASCII letters.
func NormalEmail(s string) string {
	b := []byte(s)
	for i, c := range b {
		if 'A' <= c && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}

// bindEmailSQL binds an email entry to the first identity it matches. The
// condition on subject makes two concurrent first sign-ins bind it once
// (ADR-0007 §3.1, A-01). A variable so that A-01's planted defect can drop
// it in a test build.
var bindEmailSQL = `UPDATE allowlist SET subject = ?, bound_at = ?
	WHERE issuer = ? AND email = ? AND subject IS NULL RETURNING id`

// admit returns the id of the entry that admits id ("" for none), binding
// an email entry at its first match (bound).
func admit(ctx context.Context, tx *sql.Tx, id Identity, adm Admission, now time.Time) (entry string, bound bool, err error) {
	err = tx.QueryRowContext(ctx, `SELECT id FROM allowlist WHERE issuer = ? AND subject = ?`,
		id.Issuer, id.Subject).Scan(&entry)
	switch {
	case err == nil:
		return entry, false, nil
	case !errors.Is(err, sql.ErrNoRows):
		return "", false, err
	}
	// An email entry matches only at a trusted issuer, and only an address
	// the issuer verified (a sanitised address that changed is not verified;
	// auth/sanitiseClaims). Never at another issuer: the entry names one.
	if !adm.EmailTrusted || !id.EmailVerified || id.Email == "" {
		return "", false, nil
	}
	// Never to a disabled user: a disallowed account comes back only by its
	// (iss, sub), in `admin allow` (review signup-allowlist-1, M1). Otherwise
	// an entry left over, or one meant for someone else whose address the
	// account takes, would undo the disallow and hand it the entry.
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

// AllowEntry is one allowlist entry, with the user it admitted, if any.
type AllowEntry struct {
	ID      string
	Issuer  string
	Email   string // an email entry's address; "" for an (iss, sub) entry
	Subject string // "" for an email entry not yet bound
	// CreatedAt is when it was allowed; BoundAt when an email entry first
	// matched.
	CreatedAt time.Time
	BoundAt   *time.Time
	// UserID and UserStatus are the user of (Issuer, Subject), if one exists.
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

// AddAllowEntry adds an entry: e.Email (normalised here) or e.Subject, at
// e.Issuer. If an entry already admits the same (issuer, email), or the
// same (issuer, subject) (an email entry bound to it included), nothing
// changes and that entry is returned with added false. An (issuer,
// subject) entry also re-enables that identity's user if `disallow`
// disabled it (enabled): the only way a disallowed account comes back
// (review signup-allowlist-1, M1). An email entry never re-enables.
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

// Disallowed is what RemoveAllow changed.
type Disallowed struct {
	Entries []string // the entries removed
	// UserID is the user of the identity, if one exists; Disabled reports
	// that this call disabled it (it was active).
	UserID   string
	Disabled bool
	// SameEmail, for a disallow by email that disabled no one, are the users
	// at the issuer whose stored email is the address (also with
	// ErrNotFound): what the operator may have meant to disallow.
	SameEmail []User
}

// RemoveAllow removes the entries for an identity and disables its user,
// in one transaction (`admin disallow`, ADR-0006 §7.2). The identity is
// (issuer, subject), or the identity the email entry (issuer, email) was
// bound to; an email entry not yet bound only goes. A user with no entry
// (signed up while sign-up was open) is disabled all the same. The
// disabled user's sessions are no longer authenticated from now; the
// server's sweep revokes them and tells the live side (EndStaleSessions).
// Nothing to remove and no user is ErrNotFound.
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
		// By email with no account bound to the entry: the accounts at this
		// issuer that show the address were admitted another way (their
		// (iss, sub)), or before the entry. Listed for the operator to
		// disallow by (iss, sub); display only, never a match.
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

// Allowlist returns every entry, oldest first, each with its user.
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

// UsersWithoutEntry returns the users no entry admits (signed up while
// sign-up was open, or whose entry was removed), oldest first.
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

// trimRefusalsSQL keeps the newest keep signup.refused events. A variable
// so that the bound's test can plant its removal.
var trimRefusalsSQL = `DELETE FROM audit_events WHERE type = 'signup.refused' AND id <=
	(SELECT id FROM audit_events WHERE type = 'signup.refused' ORDER BY id DESC LIMIT 1 OFFSET ?)`

// RecordSignUpRefused records a refused sign-up (e's type must be
// audit.SignUpRefused) and deletes all but the newest keep of them, in one
// transaction: any account at a provider can cause one, so they cannot grow
// the table without bound (ADR-0006 §7.2).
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

// RevokeAllSessions revokes every unrevoked session, each with its audit
// event e, in one transaction, and returns how many (`admin revoke-sessions
// --all`, a restore step, ADR-0006 §9.1).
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

// RaiseEpochs raises every machine's policy epoch by by, one audit event
// each, in one transaction, and returns how many machines (`admin
// raise-epochs`, a restore step: ADR-0006 §9.1).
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
