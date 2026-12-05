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
// with lem-control admin reports. Nothing writes one yet: the report
// actions and the report form come with sharing and publishing (ADR-0011
// §20 steps 2 and 5).

// ReportReasons are the categories a report takes: ADR-0011 §12.2's. The
// code checks them (AddReport), not the table, so that sharing can add
// categories without rebuilding it.
var ReportReasons = []string{"phishing", "malware", "csam", "copyright", "other"}

// MaxReportText is the most bytes of a report's text.
const MaxReportText = 4000

// Report is one abuse report.
type Report struct {
	ID             string
	CreatedAt      time.Time
	ReporterUserID string // "" for an anonymous visitor
	SubjectUserID  string // a user reported, or ""
	SubjectGrantID string // a grant reported (a share or a publication), or ""
	Reason         string // one of ReportReasons
	Text           string // the reporter's words, as given; may be empty
}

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

// AddReport stores r and records report.received with it, in one
// transaction: the reporter as the actor (none for an anonymous visitor)
// and the reason as the event's reason. Its text is kept as given, valid
// UTF-8 of at most MaxReportText bytes, and is never part of the audit
// event; whoever shows it makes it printable.
func (d *DB) AddReport(ctx context.Context, r Report) error {
	switch {
	case r.ID == "" || r.CreatedAt.IsZero():
		return fmt.Errorf("%w: an ID and a time are required", ErrBadReport)
	case r.SubjectUserID == "" && r.SubjectGrantID == "":
		return fmt.Errorf("%w: a report names a user, a grant or both", ErrBadReport)
	case r.SubjectGrantID != "" && !grantIDRE.MatchString(r.SubjectGrantID):
		return fmt.Errorf("%w: the grant is not an identifier", ErrBadReport)
	case !validReason(r.Reason):
		return fmt.Errorf("%w: reason %q", ErrBadReport, r.Reason)
	case len(r.Text) > MaxReportText || !utf8.ValidString(r.Text):
		return fmt.Errorf("%w: the text is not UTF-8 of at most %d bytes", ErrBadReport, MaxReportText)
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

// Reports returns every report, oldest first.
func (d *DB) Reports(ctx context.Context) ([]Report, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT id, created_at, coalesce(reporter_user_id, ''),
		coalesce(subject_user_id, ''), coalesce(subject_grant_id, ''), reason, text
		FROM reports ORDER BY created_at, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Report
	for rows.Next() {
		var r Report
		var at int64
		if err := rows.Scan(&r.ID, &at, &r.ReporterUserID, &r.SubjectUserID, &r.SubjectGrantID, &r.Reason,
			&r.Text); err != nil {
			return nil, err
		}
		r.CreatedAt = fromUnix(at)
		out = append(out, r)
	}
	return out, rows.Err()
}
