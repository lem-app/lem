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

// Only an address the identity's own issuer verified, at an issuer trusted for email, against
// addresses verified the same way: an issuer that asserts any address it likes could otherwise
// keep its owner from signing up, or learn that the address has an account.
func verifiedEmailTaken(ctx context.Context, tx *sql.Tx, id Identity, adm Admission) (bool, error) {
	if !adm.EmailTrusted || !id.EmailVerified || id.Email == "" || len(adm.EmailTrustedIssuers) == 0 {
		return false, nil
	}
	args := []any{NormalEmail(id.Email)}
	for _, iss := range adm.EmailTrustedIssuers {
		args = append(args, iss)
	}
	var one int
	err := tx.QueryRowContext(ctx, `SELECT 1 FROM user_identities WHERE email_verified = 1 AND lower(email) = ?
		AND issuer IN (?`+strings.Repeat(", ?", len(adm.EmailTrustedIssuers)-1)+`) LIMIT 1`, args...).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func userEntry(ctx context.Context, tx *sql.Tx, userID string) (string, error) {
	var entry string
	err := tx.QueryRowContext(ctx, `SELECT a.id FROM allowlist a JOIN user_identities i
		ON i.issuer = a.issuer AND i.subject = a.subject WHERE i.user_id = ? ORDER BY a.created_at, a.id LIMIT 1`,
		userID).Scan(&entry)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return entry, err
}

type UserIdentity struct {
	Issuer    string
	Subject   string
	CreatedAt time.Time
}

func (d *DB) IdentitiesOfUser(ctx context.Context, userID string) ([]UserIdentity, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT issuer, subject, created_at FROM user_identities
		WHERE user_id = ? ORDER BY created_at, issuer`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []UserIdentity
	for rows.Next() {
		var i UserIdentity
		var created int64
		if err := rows.Scan(&i.Issuer, &i.Subject, &created); err != nil {
			return nil, err
		}
		i.CreatedAt = fromUnix(created)
		out = append(out, i)
	}
	return out, rows.Err()
}

// "" when the identity is no one's; else its user and when it was connected.
func (d *DB) IdentityOwner(ctx context.Context, issuer, subject string) (string, time.Time, error) {
	var uid string
	var created int64
	err := d.db.QueryRowContext(ctx, `SELECT user_id, created_at FROM user_identities WHERE issuer = ? AND subject = ?`,
		issuer, subject).Scan(&uid, &created)
	if errors.Is(err, sql.ErrNoRows) {
		return "", time.Time{}, nil
	}
	return uid, fromUnix(created), err
}

// Attaches an identity to a user; one that is already someone's is never moved. Linking an
// identity the user already has changes nothing and records nothing.
func (d *DB) LinkIdentity(ctx context.Context, userID string, id Identity, now time.Time, e audit.Event) (linked bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		var owner string
		switch err := tx.QueryRowContext(ctx, `SELECT user_id FROM user_identities WHERE issuer = ? AND subject = ?`,
			id.Issuer, id.Subject).Scan(&owner); {
		case errors.Is(err, sql.ErrNoRows):
		case err != nil:
			return err
		case owner == userID:
			return nil
		default:
			return ErrIdentityTaken
		}
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM user_identities WHERE user_id = ? AND issuer = ?`,
			userID, id.Issuer).Scan(&n); err != nil {
			return err
		}
		if n > 0 {
			return ErrIssuerLinked
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO user_identities
			(issuer, subject, user_id, email, email_verified, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
			id.Issuer, id.Subject, userID, id.Email, id.EmailVerified, unix(now)); err != nil {
			return err
		}
		linked = true
		return insertAudit(ctx, tx, now, e)
	})
	return linked, err
}

// Removes the user's identity at issuer and ends the sessions it signed in. The user keeps at
// least one identity, and users.issuer and users.subject move to the oldest one left when they
// named the one removed, so the identity can later sign up anew.
// With needEntry (allowlist sign-up), an identity left must have an allowlist entry, or the
// account could no longer sign in.
func (d *DB) DisconnectIdentity(ctx context.Context, userID, issuer string, needEntry bool, now time.Time, e, revoked audit.Event) ([]Session, error) {
	var out []Session
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM user_identities WHERE user_id = ?`, userID).Scan(&n); err != nil {
			return err
		}
		var subject string
		switch err := tx.QueryRowContext(ctx, `SELECT subject FROM user_identities WHERE user_id = ? AND issuer = ?`,
			userID, issuer).Scan(&subject); {
		case errors.Is(err, sql.ErrNoRows):
			return ErrNotFound
		case err != nil:
			return err
		}
		if n < 2 {
			return ErrLastIdentity
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM user_identities WHERE user_id = ? AND issuer = ?`, userID, issuer); err != nil {
			return err
		}
		if needEntry {
			switch entry, err := userEntry(ctx, tx, userID); {
			case err != nil:
				return err
			case entry == "":
				return ErrNoEntryLeft
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE users SET (issuer, subject, email, email_verified) =
			(SELECT i.issuer, i.subject, i.email, i.email_verified FROM user_identities i WHERE i.user_id = users.id
			 ORDER BY i.created_at, i.issuer LIMIT 1)
			WHERE id = ? AND issuer = ? AND subject = ?`, userID, issuer, subject); err != nil {
			return err
		}
		if err := insertAudit(ctx, tx, now, e); err != nil {
			return err
		}
		rows, err := tx.QueryContext(ctx, `UPDATE sessions SET revoked_at = ?
			WHERE user_id = ? AND issuer = ? AND revoked_at IS NULL RETURNING `+sessionCols, unix(now), userID, issuer)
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
			ev := revoked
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
