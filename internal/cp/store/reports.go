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

// Abuse reports (ADR-0010 §9, ADR-0011 §12.3, migration 13): one table for
// reports from Lem users and from anonymous visitors, read by the operator
// with lem-control admin reports. Reports arrive through
// internal/cp/reports, which applies the intake limits; the report actions
// and the report form that call it come with sharing and publishing
// (ADR-0011 §20 steps 2 and 5).

// ReportReasons are the categories a report takes: ADR-0011 §12.2's
// (phishing, malware, csam, copyright, other) and the three sharing's
// flows add (ADR-0010 §9: a report on an invitation or a share): spam, an
// unwanted invitation; impersonation, someone posing as another person
// or as Lem; harassment, abuse aimed at the reporter. The code checks them
// (AddReport), not the table, so that a category is added without
// rebuilding it.
var ReportReasons = []string{"phishing", "malware", "csam", "copyright", "spam", "impersonation", "harassment", "other"}

// MaxReportText is the most bytes of a report's text.
const MaxReportText = 4000

// ReportRetention is how long a report is kept (ADR-0011 §12.4: abuse
// reports and takedowns, 1 year); PruneReports removes older ones.
const ReportRetention = 365 * 24 * time.Hour

// MaxReportsListed bounds one ReportsPage.
const MaxReportsListed = 1000

// Report is one abuse report.
type Report struct {
	ID             string // rpt and a ULID (ReportIDPattern)
	CreatedAt      time.Time
	ReporterUserID string // "" for an anonymous visitor
	SubjectUserID  string // a user reported, or ""
	SubjectGrantID string // a grant reported (a share or a publication), or ""
	Reason         string // one of ReportReasons
	Text           string // the reporter's words, as given; may be empty
	// Held is the operator's legal hold (ADR-0011 §12.5): a held report
	// is never pruned. AddReport ignores it; SetReportHold sets it.
	Held bool
}

// ReportIDPattern is a report's ID: rpt and an upper-case Crockford ULID,
// letters and digits only, so that an audit reason can name it.
const ReportIDPattern = `^rpt[0-9A-HJKMNP-TV-Z]{26}$`

var reportIDRE = regexp.MustCompile(ReportIDPattern)

// ErrBadReport is AddReport's refusal of a report outside its rules.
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

// Validate is AddReport's check of r, without the database: an ID and a
// time, a subject, a grant that is an identifier, a known reason, and text
// of valid UTF-8 within MaxReportText. Its refusals wrap ErrBadReport.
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

// AddReport stores r and records report.received with it, in one
// transaction: the reporter as the actor (none for an anonymous visitor)
// and the reason as the event's reason. Its text is kept as given, valid
// UTF-8 of at most MaxReportText bytes, and is never part of the audit
// event; whoever shows it makes it printable.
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

// Reports returns every report, oldest first.
func (d *DB) Reports(ctx context.Context) ([]Report, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT `+reportCols+` FROM reports ORDER BY created_at, id`)
	if err != nil {
		return nil, err
	}
	return scanReports(rows)
}

// ReportsPage returns the newest limit reports made at or after since
// (the zero time: all), oldest first among them, and how many reports
// match in all: a listing cut at limit drops the oldest, never the newest.
// limit is 1 to MaxReportsListed.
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

// ReasonCSAM is the report category that is never pruned (PruneReports)
// and has its own intake allowance (internal/cp/reports).
const ReasonCSAM = "csam"

// PruneReports deletes the reports made before before (ADR-0011 §12.4:
// ReportRetention) and returns how many went. A report's audit event
// (report.received) stays: it carries no report text.
//
// A csam report is never deleted here: ADR-0011 §12.4 keeps it a year from
// the report to NCMEC, not from its own arrival, and the table does not
// record that report; only the operator removes one. Neither is a held
// report (SetReportHold, §12.5's legal holds), whatever its age.
func (d *DB) PruneReports(ctx context.Context, before time.Time) (int64, error) {
	res, err := d.db.ExecContext(ctx, `DELETE FROM reports WHERE created_at < ? AND reason <> ? AND held = 0`,
		unix(before), ReasonCSAM)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// SetReportHold places (held true) or lifts the operator's legal hold on
// a report, and reports whether that changed anything. A change records
// report.held (Reason "on=<id>" or "off=<id>") at now in the same
// transaction; no change records nothing. ErrNotFound if there is no
// such report.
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
