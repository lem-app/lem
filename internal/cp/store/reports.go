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
	"fmt"
	"regexp"
	"time"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/cp/audit"
)

// Checked in code, not by the table, so a category is added without rebuilding it.
var ReportReasons = []string{"phishing", "malware", "csam", "copyright", "spam", "impersonation", "harassment", "other"}

const MaxReportText = 4000

const ReportRetention = 365 * 24 * time.Hour

const MaxReportsListed = 1000

type Report struct {
	ID             string
	CreatedAt      time.Time
	ReporterUserID string
	SubjectUserID  string
	SubjectGrantID string
	Reason         string
	Text           string
	Held           bool
}

// Letters and digits only, so that an audit reason can name it.
const ReportIDPattern = `^rpt[0-9A-HJKMNP-TV-Z]{26}$`

var reportIDRE = regexp.MustCompile(ReportIDPattern)

var ErrBadReport = errors.New("store: not a valid report")

var grantIDRE = regexp.MustCompile(`^[\x21-\x7e]{1,255}$`)

func validReason(r string) bool {
	for _, v := range ReportReasons {
		if r == v {
			return true
		}
	}
	return false
}

func (r Report) Validate() error {
	switch {
	case r.ID == "" || r.CreatedAt.IsZero():
		return fmt.Errorf("%w: an ID and a time are required", ErrBadReport)
	case !reportIDRE.MatchString(r.ID):
		return fmt.Errorf("%w: the ID is not rpt and a ULID", ErrBadReport)
	case r.SubjectUserID == "" && r.SubjectGrantID == "":
		return fmt.Errorf("%w: a report names a user, a grant or both", ErrBadReport)
	case r.SubjectGrantID != "" && !grantIDRE.MatchString(r.SubjectGrantID):
		return fmt.Errorf("%w: the grant is not an identifier", ErrBadReport)
	case r.SubjectUserID != "" && !grantIDRE.MatchString(r.SubjectUserID):
		return fmt.Errorf("%w: the user is not an identifier", ErrBadReport)
	case !validReason(r.Reason):
		return fmt.Errorf("%w: reason %q", ErrBadReport, r.Reason)
	case len(r.Text) > MaxReportText || !utf8.ValidString(r.Text):
		return fmt.Errorf("%w: the text is not UTF-8 of at most %d bytes", ErrBadReport, MaxReportText)
	}
	return nil
}

// The text is never part of the audit event; whoever shows it makes it printable.
func (d *DB) AddReport(ctx context.Context, r Report) error {
	if err := r.Validate(); err != nil {
		return err
	}
	return d.tx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO reports
			(id, created_at, reporter_user_id, subject_user_id, subject_grant_id, reason, text)
			VALUES (?, ?, ?, ?, ?, ?, ?)`, r.ID, unix(r.CreatedAt), nullStr(r.ReporterUserID),
			nullStr(r.SubjectUserID), nullStr(r.SubjectGrantID), r.Reason, r.Text); err != nil {
			return err
		}
		return insertAudit(ctx, tx, r.CreatedAt, audit.Event{Type: audit.ReportReceived,
			ActorID: r.ReporterUserID, Reason: r.Reason})
	})
}

const reportCols = `id, created_at, coalesce(reporter_user_id, ''), coalesce(subject_user_id, ''),
	coalesce(subject_grant_id, ''), reason, text, held`

func (d *DB) Reports(ctx context.Context) ([]Report, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT `+reportCols+` FROM reports ORDER BY created_at, id`)
	if err != nil {
		return nil, err
	}
	return scanReports(rows)
}

// A listing cut at limit drops the oldest, never the newest.
func (d *DB) ReportsPage(ctx context.Context, since time.Time, limit int) (rs []Report, matching int, err error) {
	if limit < 1 || limit > MaxReportsListed {
		return nil, 0, fmt.Errorf("store: report limit %d out of 1-%d", limit, MaxReportsListed)
	}
	from := int64(0)
	if !since.IsZero() {
		from = unix(since)
	}
	if err := d.db.QueryRowContext(ctx, `SELECT count(*) FROM reports WHERE created_at >= ?`, from).Scan(&matching); err != nil {
		return nil, 0, err
	}
	rows, err := d.db.QueryContext(ctx, `SELECT * FROM (SELECT `+reportCols+` FROM reports WHERE created_at >= ?
		ORDER BY created_at DESC, id DESC LIMIT ?) ORDER BY 2, 1`, from, limit)
	if err != nil {
		return nil, 0, err
	}
	rs, err = scanReports(rows)
	return rs, matching, err
}

const ReasonCSAM = "csam"

// A csam report is kept a year from the report to NCMEC, which the table does
// not record, so only the operator removes one.
func (d *DB) PruneReports(ctx context.Context, before time.Time) (int64, error) {
	res, err := d.db.ExecContext(ctx, `DELETE FROM reports WHERE created_at < ? AND reason <> ? AND held = 0`,
		unix(before), ReasonCSAM)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (d *DB) SetReportHold(ctx context.Context, id string, held bool, now time.Time) (changed bool, err error) {
	err = d.tx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE reports SET held = ? WHERE id = ? AND held <> ?`, held, id, held)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 1 {
			changed = true
			v := "off"
			if held {
				v = "on"
			}
			return insertAudit(ctx, tx, now, audit.Event{Type: audit.ReportHeld, Reason: v + "=" + id})
		}
		var exists int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM reports WHERE id = ?`, id).Scan(&exists); err != nil {
			return err
		}
		if exists == 0 {
			return ErrNotFound
		}
		return nil
	})
	if err != nil {
		return false, err
	}
	return changed, nil
}

func scanReports(rows *sql.Rows) ([]Report, error) {
	defer rows.Close()
	var out []Report
	for rows.Next() {
		var r Report
		var at int64
		if err := rows.Scan(&r.ID, &at, &r.ReporterUserID, &r.SubjectUserID, &r.SubjectGrantID, &r.Reason,
			&r.Text, &r.Held); err != nil {
			return nil, err
		}
		r.CreatedAt = fromUnix(at)
		out = append(out, r)
	}
	return out, rows.Err()
}
