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
	ents := entitlements.New(c.db, c.cfg)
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

// reports lists the abuse reports, oldest first (ADR-0010 §9). A report's
// text comes from anyone, an anonymous visitor included: it is printed
// only through printable, so that it cannot drive the operator's terminal.
func (c *run) reports(ctx context.Context, _ []string) error {
	rs, err := c.db.Reports(ctx)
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
		fmt.Fprintf(c.out, "%s  %s  %s  reporter %s  subject user %s  grant %s\n", printable(r.ID),
			r.CreatedAt.Format(time.RFC3339), printable(r.Reason), or(printable(r.ReporterUserID), "anonymous"),
			or(printable(r.SubjectUserID), "-"), or(printable(r.SubjectGrantID), "-"))
		if t := printable(r.Text); t != "" {
			fmt.Fprintf(c.out, "  %s\n", t)
		}
	}
	fmt.Fprintf(c.out, "\n%d reports\n", len(rs))
	return nil
}
