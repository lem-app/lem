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

// Package admin is `lem-control admin`: the operator's commands on the
// control-plane host (ADR-0006 §7.2, §9.1, R-2). They read the same
// configuration as the server (LEM_CONFIG) and act on its database file
// directly, beside the running server (`docker compose exec control
// lem-control admin …`) or with it stopped (a restore). There is no network
// admin API: whoever can run this can already read and write the database.
//
//	allow <provider> <email>              admit a verified email at that provider (bound to the
//	                                      account of its first sign-in)
//	allow <provider> <issuer> <subject>   admit one account, as a refused sign-in logged it;
//	                                      the only way to re-enable a disallowed account
//	disallow <provider> <email>           remove the entry, and disable the account it admitted
//	disallow <provider> <issuer> <subject>
//	list                                  the entries, and the users no entry admits
//	revoke-sessions --all                 end every sign-in session (restore)
//	raise-epochs --by N                   raise every machine's policy epoch by N (restore)
//	revoke-machine <machine-id>           remove a machine for good (restore)
//	new-permit-key                        replace the permit-signing key file (restore)
//	check                                 the database's integrity check (restore, drill)
//	entitle <user-id> [<key>=<value> --note <why> | <key>=default | plan=<plan>]
//	                                      show a user's limits, or change one (ADR-0011 §10.3)
//	reports [--since <when>] [--limit <n>]  the abuse reports (ADR-0010 §9)
//	hold-report <report-id> on|off        the operator's legal hold on a report (ADR-0011 §12.5)
//
// <provider> is an issuer's slug in the configuration.
package admin

import (
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
)

// Usage is the commands' synopsis.
var Usage = `usage: lem-control admin <command>

  allow <provider> <email>              admit the account that signs in at <provider> with this
                                        verified email (the provider must be email_verified_trusted)
  allow <provider> <issuer> <subject>   admit one account, as a refused sign-in or list shows it;
                                        the only way to re-enable a disallowed account
  disallow <provider> <email>           remove that entry, and disable the account it admitted
  disallow <provider> <issuer> <subject>
                                        remove the account's entries and disable it
  list                                  list the entries, and the users no entry admits
  revoke-sessions --all                 end every sign-in session (a restore step)
  raise-epochs --by N                   raise every machine's policy epoch by N (a restore step)
  revoke-machine <machine-id>           remove a machine for good (a restore step)
  new-permit-key                        replace the permit-signing key file; the next start
                                        withdraws the old key (a restore step)
  check                                 run the database's integrity check (a restore step)
  entitle <user-id>                     show the user's plan and every limit, and where each comes from
  entitle <user-id> <key>=<value> --note <why>
                                        override one limit for the user: a whole number, unlimited,
                                        bytes as 7GB, days, or on|off, as the key takes
  entitle <user-id> <key>=default       remove the user's override of <key>: the plan's value applies
  entitle <user-id> plan=<plan>         set the user's plan (this release knows one: free)
  reports [--since <when>] [--limit <n>]
                                        list abuse reports: the newest <n> (default 100, at most
                                        1000) made since <when> (7d, or an RFC 3339 time; default
                                        all), printed oldest first
  hold-report <report-id> on|off        place or lift a legal hold on a report: a held report is
                                        never pruned

<provider> is an issuer's slug in the configuration (LEM_CONFIG). <user-id> is a user's id
(u_…), as list shows it. The keys: ` + entitlements.KeyNames() + `.
`

// MaxEpochRaise bounds raise-epochs --by: ADR-0006 §9.1 uses 1000.
const MaxEpochRaise = 1_000_000

// Exit codes.
const (
	ExitOK    = 0
	ExitError = 1
	ExitUsage = 2
)

// Main runs one command and returns its exit code. env and readFile load the
// configuration as the server does; now is the clock (nil: time.Now).
func Main(ctx context.Context, args []string, env config.Env, readFile func(string) ([]byte, error),
	stdout, stderr io.Writer, now func() time.Time) int {
	if now == nil {
		now = time.Now
	}
	if len(args) == 0 || args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprint(stderr, Usage)
		if len(args) == 0 {
			return ExitUsage
		}
		return ExitOK
	}
	cmd, ok := commands[args[0]]
	if !ok || !cmd.arity(len(args)-1) {
		fmt.Fprintf(stderr, "lem-control admin: unknown command or wrong arguments: %q\n\n%s", strings.Join(args, " "), Usage)
		return ExitUsage
	}
	cfg, err := config.Load(env, readFile)
	if errors.Is(err, config.ErrDisabled) {
		fmt.Fprintf(stderr, "lem-control admin: no configuration: set %s, as for the server\n", config.EnvConfig)
		return ExitError
	}
	if err == nil {
		// As the server: a plans block it cannot apply stops every command.
		err = entitlements.CheckConfig(cfg)
	}
	if err != nil {
		fmt.Fprintf(stderr, "lem-control admin: %v\n", err)
		return ExitError
	}
	// check reads a database that must exist already: opening would create
	// an empty one, which passes.
	if cmd.existing {
		if _, err := os.Stat(cfg.DatabasePath); err != nil {
			fmt.Fprintf(stderr, "lem-control admin %s: %v\n", args[0], err)
			return ExitError
		}
	}
	db, err := store.Open(ctx, cfg.DatabasePath)
	if err != nil {
		fmt.Fprintf(stderr, "lem-control admin: %v\n", err)
		return ExitError
	}
	defer db.Close()
	db.SetClock(now)
	c := &run{cfg: cfg, db: db, out: stdout, now: now()}
	if err := cmd.run(c, ctx, args[1:]); err != nil {
		var u usageError
		if errors.As(err, &u) {
			fmt.Fprintf(stderr, "lem-control admin: %v\n", err)
			return ExitUsage
		}
		fmt.Fprintf(stderr, "lem-control admin %s: %v\n", args[0], err)
		return ExitError
	}
	return ExitOK
}

type usageError struct{ error }

func usagef(format string, a ...any) error { return usageError{fmt.Errorf(format, a...)} }

type run struct {
	cfg *config.Config
	db  *store.DB
	out io.Writer
	now time.Time
}

type command struct {
	arity func(n int) bool
	run   func(c *run, ctx context.Context, args []string) error
	// existing: the database must exist already (check).
	existing bool
}

var commands = map[string]command{
	"allow":           {func(n int) bool { return n == 2 || n == 3 }, (*run).allow, false},
	"disallow":        {func(n int) bool { return n == 2 || n == 3 }, (*run).disallow, false},
	"list":            {func(n int) bool { return n == 0 }, (*run).list, false},
	"revoke-sessions": {func(n int) bool { return n == 1 }, (*run).revokeSessions, false},
	"raise-epochs":    {func(n int) bool { return n == 2 }, (*run).raiseEpochs, false},
	"revoke-machine":  {func(n int) bool { return n == 1 }, (*run).revokeMachine, false},
	"new-permit-key":  {func(n int) bool { return n == 0 }, (*run).newPermitKey, false},
	"check":           {func(n int) bool { return n == 0 }, (*run).check, true},
	"entitle":         {func(n int) bool { return n == 1 || n == 2 || n == 4 }, (*run).entitle, false},
	"reports":         {func(n int) bool { return n == 0 || n == 2 || n == 4 }, (*run).reports, false},
	"hold-report":     {func(n int) bool { return n == 2 }, (*run).holdReport, false},
}

var (
	// subjectRE is an OIDC sub: up to 255 ASCII characters (Core §2), here
	// without spaces, so that the log line it is copied from is unambiguous.
	subjectRE = regexp.MustCompile(`^[\x21-\x7e]{1,255}$`)
	// emailRE is an ASCII address with one @ and a dotted domain. Anything
	// else (an internationalised address, say) takes the (iss, sub) form.
	emailRE     = regexp.MustCompile(`^[A-Za-z0-9.!#$%&'*+/=?^_{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$`)
	machineIDRE = regexp.MustCompile(`^m_[0-9A-Z]{26}$`)
	userIDRE    = regexp.MustCompile(`^u_[0-9A-Z]{26}$`)
)

// identity is the <provider> <email> or <provider> <issuer> <subject> of
// allow and disallow.
type identity struct {
	iss            config.Issuer
	email, subject string
}

func (c *run) identity(args []string) (identity, error) {
	iss, ok := c.cfg.Issuer(args[0])
	if !ok {
		var slugs []string
		for _, i := range c.cfg.Issuers {
			slugs = append(slugs, i.Slug)
		}
		return identity{}, usagef("no provider %q in the configuration (providers: %s)", args[0], strings.Join(slugs, ", "))
	}
	id := identity{iss: iss}
	if len(args) == 2 {
		if !emailRE.MatchString(args[1]) || !strings.Contains(args[1][strings.IndexByte(args[1], '@'):], ".") {
			return identity{}, usagef("%q is not an email address this form takes; use <provider> <issuer> <subject>", args[1])
		}
		id.email = store.NormalEmail(args[1])
		return id, nil
	}
	if config.CanonicalIssuerURL(args[1], iss.Kind == config.KindGitHub) != iss.URL {
		return identity{}, usagef("issuer %q is not provider %s's issuer (%s)", args[1], iss.Slug, iss.URL)
	}
	if !subjectRE.MatchString(args[2]) {
		return identity{}, usagef("subject %q must be 1-255 printable ASCII characters without spaces", args[2])
	}
	id.subject = args[2]
	return id, nil
}

func (i identity) String() string {
	if i.email != "" {
		return i.iss.Slug + " " + i.email
	}
	return i.iss.Slug + " " + i.iss.URL + " " + i.subject
}

func (c *run) allow(ctx context.Context, args []string) error {
	id, err := c.identity(args)
	if err != nil {
		return err
	}
	if id.email != "" && !id.iss.EmailVerifiedTrusted {
		// ADR-0007 §3.1: an email entry matches only at an issuer whose
		// verified-email claim is the provider's own word.
		return usagef("provider %s is not marked email_verified_trusted, so an email cannot admit anyone there; "+
			"use: allow %s %s <subject>, with the subject a refused sign-in logged", id.iss.Slug, id.iss.Slug, id.iss.URL)
	}
	e, added, enabled, err := c.db.AddAllowEntry(ctx, store.AllowEntry{
		ID: token.NewID("al", c.now), Issuer: id.iss.URL, Email: id.email, Subject: id.subject,
	}, c.now)
	if err != nil {
		return err
	}
	if added {
		fmt.Fprintf(c.out, "allowed: %s (entry %s)\n", id, e.ID)
	} else {
		fmt.Fprintf(c.out, "already allowed: %s (entry %s)\n", id, e.ID)
	}
	if enabled {
		fmt.Fprintf(c.out, "enabled user %s again (it was disallowed)\n", e.UserID)
	}
	return nil
}

// disallowLine is the command that disallows one account by its (iss, sub).
func disallowLine(slug string, u store.User) string {
	return "lem-control admin disallow " + slug + " " + u.Issuer + " " + u.Subject
}

func (c *run) disallow(ctx context.Context, args []string) error {
	id, err := c.identity(args)
	if err != nil {
		return err
	}
	d, err := c.db.RemoveAllow(ctx, id.iss.URL, id.email, id.subject, c.now)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return err
	}
	for _, e := range d.Entries {
		fmt.Fprintf(c.out, "removed entry %s\n", e)
	}
	switch {
	case d.Disabled:
		fmt.Fprintf(c.out, "disabled user %s: signed out now; a running control plane ends their sessions and "+
			"connections within a minute\n", d.UserID)
	case d.UserID != "":
		fmt.Fprintf(c.out, "user %s was already disabled\n", d.UserID)
	case len(d.SameEmail) > 0:
		// The address belongs to accounts admitted another way (by their
		// (iss, sub)): this disabled none of them.
		fmt.Fprintf(c.out, "no account was bound to %s, but these accounts at %s show the address and were "+
			"not disallowed; to disallow one, run its line:\n", id.email, id.iss.Slug)
		for _, u := range d.SameEmail {
			fmt.Fprintf(c.out, "  %s    # user %s, %s\n", disallowLine(id.iss.Slug, u), u.ID, u.Status)
		}
	case err == nil:
		fmt.Fprintln(c.out, "no account had signed in with this entry")
	}
	if errors.Is(err, store.ErrNotFound) {
		return fmt.Errorf("no entry for %s, and no account was disallowed", id)
	}
	return nil
}

func (c *run) list(ctx context.Context, _ []string) error {
	entries, err := c.db.Allowlist(ctx)
	if err != nil {
		return err
	}
	users, err := c.db.UsersWithoutEntry(ctx)
	if err != nil {
		return err
	}
	slug := map[string]string{}
	for _, i := range c.cfg.Issuers {
		slug[i.URL] = i.Slug
	}
	provider := func(iss string) string {
		if s, ok := slug[iss]; ok {
			return s
		}
		return iss + " (not configured)"
	}
	or := func(s, alt string) string {
		if s == "" {
			return alt
		}
		return s
	}
	tw := tabwriter.NewWriter(c.out, 0, 0, 2, ' ', 0)
	fmt.Fprintf(tw, "ENTRY\tPROVIDER\tEMAIL\tSUBJECT\tUSER\tSTATUS\tALLOWED\n")
	for _, e := range entries {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%s\n", e.ID, provider(e.Issuer), or(e.Email, "-"),
			or(e.Subject, "(not yet bound)"), or(e.UserID, "-"), or(e.UserStatus, "-"), e.CreatedAt.Format(time.RFC3339))
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	fmt.Fprintf(c.out, "\nmode: signup %q; %d entries\n", c.cfg.SignUp, len(entries))
	if len(users) == 0 {
		return nil
	}
	fmt.Fprintf(c.out, "\nusers no entry admits (signed up while sign-up was open, or disallowed):\n")
	tw = tabwriter.NewWriter(c.out, 0, 0, 2, ' ', 0)
	fmt.Fprintf(tw, "USER\tPROVIDER\tISSUER\tSUBJECT\tSTATUS\tCREATED\n")
	for _, u := range users {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", u.ID, provider(u.Issuer), u.Issuer, u.Subject, u.Status,
			u.CreatedAt.Format(time.RFC3339))
	}
	return tw.Flush()
}

func (c *run) revokeSessions(ctx context.Context, args []string) error {
	if args[0] != "--all" {
		return usagef("revoke-sessions takes --all (to end one user's sessions, disallow them)")
	}
	n, err := c.db.RevokeAllSessions(ctx, c.now, audit.Event{Type: audit.SessionRevoked, Reason: "admin_all"})
	if err != nil {
		return err
	}
	fmt.Fprintf(c.out, "revoked %d sessions\n", n)
	return nil
}

func (c *run) raiseEpochs(ctx context.Context, args []string) error {
	if args[0] != "--by" {
		return usagef("raise-epochs takes --by N")
	}
	by, err := strconv.ParseInt(args[1], 10, 64)
	if err != nil || by < 1 || by > MaxEpochRaise {
		return usagef("--by %q must be an integer from 1 to %d", args[1], MaxEpochRaise)
	}
	n, err := c.db.RaiseEpochs(ctx, by, c.now)
	if err != nil {
		return err
	}
	// Another process cannot reach the running server's live side: a
	// connected engine keeps the epoch it was given at authentication until
	// it next connects (review signup-allowlist-1, S1).
	fmt.Fprintf(c.out, "raised the policy epoch of %d machines by %d. A running control plane does not tell "+
		"connected engines: each takes the new epoch at its next connect, and connections open now keep "+
		"running. This is a restore step, meant to run with the server stopped (ADR-0006 §9.1)\n", n, by)
	return nil
}

func (c *run) revokeMachine(ctx context.Context, args []string) error {
	id := args[0]
	if !machineIDRE.MatchString(id) {
		return usagef("%q is not a machine id (m_ and 26 characters)", id)
	}
	m, err := c.db.MachineByID(ctx, id)
	if errors.Is(err, store.ErrNotFound) {
		return fmt.Errorf("no machine %s", id)
	}
	if err != nil {
		return err
	}
	changed, err := c.db.RevokeMachine(ctx, id, c.now, audit.Event{
		Type: audit.MachineRevoked, TenantID: m.TenantID, Reason: "admin",
	})
	if err != nil {
		return err
	}
	if !changed {
		fmt.Fprintf(c.out, "machine %s was already removed\n", id)
		return nil
	}
	// Another process cannot reach the running server's live side: its
	// lease check ends the machine's connections (within about 2 minutes),
	// and its control channel is refused at the next connect (ADR-0006 §9.1
	// runs this with the server stopped; on a live one, the dashboard's
	// Remove acts at once).
	fmt.Fprintf(c.out, "removed machine %s (%s); its key is refused from now on. A running control plane "+
		"ends its connections within about 2 minutes and refuses it at its next connect\n", id, m.Alias)
	return nil
}

// newPermitKey replaces the permit-signing key file with a fresh key
// (ADR-0006 §9.1 step 2): written beside the old one, mode 0600, then
// renamed over it, so a crash leaves one whole file and the old key is not
// kept. The running server keeps the key it loaded; the next start
// activates the new one, which withdraws the old key and raises every
// machine's epoch by 1 (ADR-0002 notes L21). A missing file is written too:
// once the database has recorded a key, the server refuses to start without
// one rather than generate it (L20).
func (c *run) newPermitKey(_ context.Context, _ []string) error {
	path := c.cfg.PermitKeyFile
	tmp := path + ".new"
	if err := os.Remove(tmp); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := signing.Generate(tmp); err != nil {
		return err
	}
	kid, err := kidOfFile(tmp)
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if d, err := os.Open(filepath.Dir(path)); err == nil {
		_ = d.Sync() // the rename is durable on the next sync otherwise
		d.Close()
	}
	fmt.Fprintf(c.out, "wrote a new permit-signing key to %s (kid %s). The next start of the control plane "+
		"withdraws the previous key and raises every machine's epoch by 1, which ends every connection: "+
		"a restore step, meant to run with the server stopped (ADR-0006 §9.1)\n", path, kid)
	return nil
}

// kidOfFile is the kid of the Ed25519 key in a PKCS#8 PEM file.
func kidOfFile(path string) (string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	block, _ := pem.Decode(raw)
	if block == nil {
		return "", fmt.Errorf("%s: no PEM block", path)
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return "", err
	}
	priv, ok := k.(ed25519.PrivateKey)
	if !ok {
		return "", fmt.Errorf("%s: not an Ed25519 key", path)
	}
	return signing.KIDOf(priv.Public().(ed25519.PublicKey)), nil
}

// check runs SQLite's integrity check on the database (ADR-0006 §9.1, the
// drill's step 2) and fails unless it answers exactly "ok".
func (c *run) check(ctx context.Context, _ []string) error {
	rows, err := c.db.SQL().QueryContext(ctx, `PRAGMA integrity_check`)
	if err != nil {
		return err
	}
	defer rows.Close()
	var lines []string
	for rows.Next() {
		var l string
		if err := rows.Scan(&l); err != nil {
			return err
		}
		lines = append(lines, l)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(lines) != 1 || lines[0] != "ok" {
		return fmt.Errorf("integrity_check: %s", strings.Join(lines, "; "))
	}
	fmt.Fprintf(c.out, "integrity_check: ok (%s)\n", c.cfg.DatabasePath)
	return nil
}
