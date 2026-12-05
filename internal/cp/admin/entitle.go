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

package admin

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// MaxNoteBytes bounds an override's --note.
const MaxNoteBytes = 200

// entitle shows a user's limits, or changes one (ADR-0011 §10.3):
//
//	entitle <user-id>
//	entitle <user-id> <key>=<value> --note <why>
//	entitle <user-id> <key>=default
//	entitle <user-id> plan=<plan>
//
// Every change is audited as entitlement.set, in the transaction that
// makes it, with what was set ("relay=20GB", "relay.cleared",
// "plan=free"); the note stays in the override's row. A running control plane reads a user's entitlements at each
// decision, so a change applies from the user's next connection (and, for
// relay, at the meter's next report for relayed sessions open now).
func (c *run) entitle(ctx context.Context, args []string) error {
	uid := args[0]
	if !userIDRE.MatchString(uid) {
		return usagef("%q is not a user id (u_ and 26 characters; list shows them)", uid)
	}
	ents, err := entitlements.New(c.db, c.cfg)
	if err != nil {
		return err
	}
	if len(args) == 1 {
		return c.showEntitlements(ctx, ents, uid)
	}
	name, value, ok := strings.Cut(args[1], "=")
	if !ok || name == "" || value == "" {
		return usagef("%q is not <key>=<value>", args[1])
	}
	note := ""
	if len(args) == 4 {
		if args[2] != "--note" {
			return usagef("entitle takes <key>=<value> --note <why>")
		}
		note = args[3]
	}
	if _, err := c.db.UserByID(ctx, uid); errors.Is(err, store.ErrNotFound) {
		return fmt.Errorf("no user %s", uid)
	} else if err != nil {
		return err
	}
	if name == "plan" {
		return c.setPlan(ctx, ents, uid, value, len(args) == 4)
	}
	k, ok := entitlements.KeyByName(name)
	if !ok {
		return usagef("no key %q (keys: plan, %s)", name, entitlements.KeyNames())
	}
	before, err := ents.For(ctx, uid)
	if err != nil {
		return err
	}
	if value == "default" {
		if len(args) == 4 {
			return usagef("a removed override keeps no note: entitle %s %s=default", uid, name)
		}
		cleared, err := c.db.ClearEntitlementOverride(ctx, uid, k.Name, c.now,
			audit.Event{Type: audit.EntitlementSet, ActorID: uid, Reason: k.Name + ".cleared"})
		if err != nil {
			return err
		}
		if !cleared {
			fmt.Fprintf(c.out, "user %s had no override of %s; it is the plan's, %s\n", uid, k.Name, k.Format(k.Get(before)))
			return nil
		}
		after, err := ents.For(ctx, uid)
		if err != nil {
			return err
		}
		fmt.Fprintf(c.out, "user %s: %s is the plan's again, %s (it was %s)\n", uid, k.Name,
			k.Format(k.Get(after)), k.Format(k.Get(before)))
		c.enforcedNote(k)
		return nil
	}
	v, err := k.Parse(value)
	if err != nil {
		return usageError{err}
	}
	if len(args) != 4 {
		return usagef("an override needs a reason: entitle %s %s=%s --note <why>", uid, name, value)
	}
	if note == "" || len(note) > MaxNoteBytes || wire.SanitizeText(note, MaxNoteBytes) != note {
		return usagef("--note must be 1-%d bytes of printable text on one line", MaxNoteBytes)
	}
	if err := c.db.SetEntitlementOverride(ctx, store.EntitlementOverride{
		UserID: uid, Key: k.Name, Value: v, SetAt: c.now, Note: note,
	}, audit.Event{Type: audit.EntitlementSet, ActorID: uid, Reason: k.Name + "=" + k.Format(v)}); err != nil {
		return err
	}
	fmt.Fprintf(c.out, "user %s: %s is %s (it was %s)\n", uid, k.Name, k.Format(v), k.Format(k.Get(before)))
	c.enforcedNote(k)
	return nil
}

// enforcedNote says when a changed limit does not act in this deployment
// or this release, so that the operator is not misled by a stored value.
func (c *run) enforcedNote(k entitlements.Key) {
	switch {
	case k.Name == "relay" && c.cfg.TURN.Allowance <= 0:
		fmt.Fprintln(c.out, "this deployment sets no relay allowance (turn.allowance), so relay is not "+
			"metered and this limit does not act until it does")
	case k.Name == "relay":
		fmt.Fprintln(c.out, "a running control plane applies it from the user's next connection, and to "+
			"relayed sessions open now at the meter's next report")
	default:
		fmt.Fprintf(c.out, "nothing in this release enforces %s yet: it is kept for sharing and "+
			"publishing (ADR-0011 §20)\n", k.Name)
	}
}

func (c *run) setPlan(ctx context.Context, ents *entitlements.Lookup, uid, plan string, withNote bool) error {
	if withNote {
		return usagef("a plan keeps no note: entitle %s plan=%s", uid, plan)
	}
	if !entitlements.KnownPlan(plan) {
		return usagef("no plan %q (this release knows: %s)", plan, entitlements.Free)
	}
	before, err := ents.For(ctx, uid)
	if err != nil {
		return err
	}
	changed, err := c.db.SetUserPlan(ctx, uid, plan, c.now,
		audit.Event{Type: audit.EntitlementSet, ActorID: uid, Reason: "plan=" + plan})
	if err != nil {
		return err
	}
	if !changed {
		fmt.Fprintf(c.out, "user %s is on plan %s already\n", uid, plan)
		return nil
	}
	fmt.Fprintf(c.out, "user %s: plan %s (it was %s); overrides are kept\n", uid, plan, printable(before.Plan))
	return nil
}

func (c *run) showEntitlements(ctx context.Context, ents *entitlements.Lookup, uid string) error {
	e, sources, err := ents.Explain(ctx, uid)
	if errors.Is(err, store.ErrNotFound) {
		return fmt.Errorf("no user %s", uid)
	}
	if err != nil {
		return err
	}
	plan := printable(e.Plan)
	if !entitlements.KnownPlan(e.Plan) {
		plan += " (not a plan this release knows: the free plan's limits)"
	}
	if !ents.Configured() {
		plan += " (this deployment configures no plans: sharing and publishing are not limited)"
	}
	fmt.Fprintf(c.out, "user %s, plan %s\n\n", uid, plan)
	tw := tabwriter.NewWriter(c.out, 0, 0, 2, ' ', 0)
	fmt.Fprintf(tw, "KEY\tVALUE\tFROM\tLIMIT\n")
	for _, s := range sources {
		from := "plan"
		if s.Override != nil {
			from = "override " + s.Override.SetAt.Format(time.RFC3339) + ": " + printable(s.Override.Note)
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", s.Key.Name, s.Key.Format(s.Value), from, s.Key.Doc)
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	if c.cfg.TURN.Allowance <= 0 {
		fmt.Fprintln(c.out, "\nthis deployment sets no relay allowance (turn.allowance): relay is not metered")
	}
	return nil
}

// printable is stored text made safe to print on the operator's terminal:
// line breaks become spaces, and C0, C1, bidi and invisible characters
// (escape sequences among them) are dropped, as the wire's display text.
func printable(s string) string {
	s = strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ", "\t", " ").Replace(s)
	return wire.SanitizeText(s, len(s))
}

// DefaultReportsListed is how many reports `admin reports` lists without
// --limit.
const DefaultReportsListed = 100

// reportsArgs reads `reports [--since <when>] [--limit <n>]`: when is an
// RFC 3339 time or a whole number of days back ("7d"); n is 1 to
// store.MaxReportsListed.
func (c *run) reportsArgs(args []string) (since time.Time, limit int, err error) {
	limit = DefaultReportsListed
	seen := map[string]bool{}
	for i := 0; i < len(args); i += 2 {
		flag, v := args[i], args[i+1]
		if seen[flag] {
			return since, 0, usagef("%s given twice", flag)
		}
		seen[flag] = true
		switch flag {
		case "--since":
			if d, ok := strings.CutSuffix(v, "d"); ok {
				n, err := strconv.Atoi(d)
				if err != nil || n < 0 || n > 3650 || d != strconv.Itoa(n) {
					return since, 0, usagef("--since %q: a whole number of days (as 7d) or an RFC 3339 time", v)
				}
				since = c.now.Add(-time.Duration(n) * 24 * time.Hour)
				continue
			}
			t, err := time.Parse(time.RFC3339, v)
			if err != nil {
				return since, 0, usagef("--since %q: a whole number of days (as 7d) or an RFC 3339 time", v)
			}
			since = t
		case "--limit":
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 || n > store.MaxReportsListed || v != strconv.Itoa(n) {
				return since, 0, usagef("--limit %q: a whole number from 1 to %d", v, store.MaxReportsListed)
			}
			limit = n
		default:
			return since, 0, usagef("reports takes --since <when> and --limit <n>, not %q", flag)
		}
	}
	return since, limit, nil
}

// reports lists abuse reports (ADR-0010 §9): the newest --limit (default
// DefaultReportsListed) made since --since (default: all), printed oldest
// first, so the newest are never the ones cut and the list reads in time
// order. A report's text comes from anyone, an anonymous visitor included:
// it is printed only through printable, so that it cannot drive the
// operator's terminal.
func (c *run) reports(ctx context.Context, args []string) error {
	since, limit, err := c.reportsArgs(args)
	if err != nil {
		return err
	}
	rs, matching, err := c.db.ReportsPage(ctx, since, limit)
	if err != nil {
		return err
	}
	if len(rs) == 0 {
		fmt.Fprintln(c.out, "no reports")
		return nil
	}
	or := func(s, alt string) string {
		if s == "" {
			return alt
		}
		return s
	}
	for _, r := range rs {
		held := ""
		if r.Held {
			held = "  held"
		}
		fmt.Fprintf(c.out, "%s  %s  %s  reporter %s  subject user %s  grant %s%s\n", printable(r.ID),
			r.CreatedAt.Format(time.RFC3339), printable(r.Reason), or(printable(r.ReporterUserID), "anonymous"),
			or(printable(r.SubjectUserID), "-"), or(printable(r.SubjectGrantID), "-"), held)
		if t := printable(r.Text); t != "" {
			fmt.Fprintf(c.out, "  %s\n", t)
		}
	}
	if matching > len(rs) {
		fmt.Fprintf(c.out, "\n%d reports, the newest %d of %d: --since or --limit for the others\n", len(rs), len(rs), matching)
		return nil
	}
	fmt.Fprintf(c.out, "\n%d reports\n", len(rs))
	return nil
}

var reportIDRE = regexp.MustCompile(store.ReportIDPattern)

// holdReport places or lifts the operator's legal hold on a report
// (ADR-0011 §12.5): `hold-report <report-id> on|off`. A held report is
// never pruned; `reports` marks it held.
func (c *run) holdReport(ctx context.Context, args []string) error {
	id, v := args[0], args[1]
	if !reportIDRE.MatchString(id) {
		return usagef("hold-report: %q is not a report id (rpt and 26 letters and digits, as reports lists it)", printable(id))
	}
	if v != "on" && v != "off" {
		return usagef("hold-report %s: on or off, not %q", id, printable(v))
	}
	changed, err := c.db.SetReportHold(ctx, id, v == "on", c.now)
	if errors.Is(err, store.ErrNotFound) {
		return fmt.Errorf("no report %s", id)
	}
	if err != nil {
		return err
	}
	switch {
	case !changed && v == "on":
		fmt.Fprintf(c.out, "report %s was already held\n", id)
	case !changed:
		fmt.Fprintf(c.out, "report %s was not held\n", id)
	case v == "on":
		fmt.Fprintf(c.out, "report %s held: it is never pruned until the hold is lifted\n", id)
	default:
		fmt.Fprintf(c.out, "report %s: hold lifted\n", id)
	}
	return nil
}
