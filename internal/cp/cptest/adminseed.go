// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package cptest

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"
)

type AdminSeed struct {
	Users, Tenants, Machines, Enrollments, Entries []string
	Disabled, Revoked                              string
	// Secrets: never in any admin response, in any encoding.
	Secrets []string
	// Personal: a user's email and a machine's alias only beside its id;
	// a name only on its own User page; an address never.
	Emails, Names, Aliases, Addresses []string
	Month                             string
	Reports, ReportTexts              []string
	OverrideNote                      string
	OldName, OldEntryEmail            string
	EntryEmails                       []string
}

func SeedAdmin(t testing.TB, db *sql.DB, now time.Time) AdminSeed {
	t.Helper()
	s := AdminSeed{Month: now.UTC().Format("2006-01")}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatalf("seed: %v\n%s", err, q)
		}
	}
	at := func(d time.Duration) int64 { return now.Add(d).Unix() }
	secret := func(n int) []byte {
		b := make([]byte, n)
		_, _ = rand.Read(b)
		s.Secrets = append(s.Secrets, hex.EncodeToString(b), strings.ToUpper(hex.EncodeToString(b)),
			base64.StdEncoding.EncodeToString(b), base64.RawURLEncoding.EncodeToString(b), base64.RawStdEncoding.EncodeToString(b))
		return b
	}
	text := func(v string) string { s.Secrets = append(s.Secrets, v); return v }
	exec(`INSERT INTO signing_keys (kid, public_key, state, created_at) VALUES ('kid-seed-1', ?, 'active', ?)`, secret(32), at(-90*24*time.Hour))

	issuers := []string{"https://idp.lem.test", "https://idp.lem.test", "https://github.lem.test"}
	for i := range 3 {
		u := fmt.Sprintf("u_01SEEDUSER%015d", i)
		tn := fmt.Sprintf("t_01SEEDTENANT%013d", i)
		email := fmt.Sprintf("seed-person-%d@lem.test", i)
		name := fmt.Sprintf("Seed Person %d", i)
		status := "active"
		if i == 2 {
			status, s.Disabled = "disabled", u
		}
		s.Users, s.Tenants = append(s.Users, u), append(s.Tenants, tn)
		s.Emails, s.Names = append(s.Emails, email), append(s.Names, name)
		// Users[1] is the oldest, so no order by creation is their order by email.
		created := at(-time.Duration(10-i) * 24 * time.Hour)
		if i == 1 {
			created = at(-11 * 24 * time.Hour)
		}
		exec(`INSERT INTO users (id, issuer, subject, email, email_verified, display_name, status, created_at)
			VALUES (?, ?, ?, ?, 1, ?, ?, ?)`, u, issuers[i], fmt.Sprintf("seed-subject-%d", i), email, name, status, created)
		exec(`INSERT INTO user_identities (issuer, subject, user_id, email, email_verified, created_at)
			VALUES (?, ?, ?, ?, 1, ?)`, issuers[i], fmt.Sprintf("seed-subject-%d", i), u, email, created)
		exec(`INSERT INTO tenants (id, kind, name, personal_of, created_at) VALUES (?, 'personal', 'Personal', ?, ?)`, tn, u, created)
		exec(`INSERT INTO memberships (tenant_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)`, tn, u, created)
		for j := range 2 {
			var revoked any
			if j == 1 {
				revoked = at(-time.Hour)
			}
			addr := fmt.Sprintf("198.51.%d.%d", 100+i, 10+j)
			s.Addresses = append(s.Addresses, addr)
			exec(`INSERT INTO sessions (token_hash, sid, user_id, created_at, last_seen_at, idle_expires_at, absolute_expires_at,
				revoked_at, last_auth_at, created_network, created_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Chrome on macOS')`,
				secret(32), fmt.Sprintf("s_seed_%d_%d", i, j), u, at(-2*time.Hour), at(-time.Duration(j+1)*time.Minute),
				at(7*24*time.Hour), at(30*24*time.Hour), revoked, at(-2*time.Hour), fmt.Sprintf("198.51.%d.0/24", 100+i))
			exec(`INSERT INTO audit_events (at, type, actor_user_id, tenant_id, session_sid, client_ip) VALUES (?, 'session.created', ?, ?, ?, ?)`,
				at(-time.Duration(j+1)*time.Hour), u, tn, fmt.Sprintf("s_seed_%d_%d", i, j), addr)
		}
		exec(`INSERT INTO audit_events (at, type, actor_user_id, tenant_id) VALUES (?, 'user.created', ?, ?)`, created, u, tn)
		exec(`INSERT INTO relay_handles (handle, user_id) VALUES (?, ?)`, text(fmt.Sprintf("seedhandle%06d", i)), u)
		exec(`INSERT INTO relay_usage (user_id, pool, month, bytes) VALUES (?, 'own', ?, ?)`, u, s.Month, int64(i+1)*3_000_000_000)
		exec(`INSERT INTO relay_usage (user_id, pool, month, bytes) VALUES (?, 'own', ?, ?)`, u, now.UTC().AddDate(0, -1, 0).Format("2006-01"), int64(i+1)*1_000_000_000)
		entry := fmt.Sprintf("al_01SEEDENTRY%014d", i)
		s.Entries = append(s.Entries, entry)
		entryEmail := email
		if i == 1 {
			s.OldEntryEmail = "seed-person-1-old@lem.test"
			entryEmail = s.OldEntryEmail
		}
		s.EntryEmails = append(s.EntryEmails, entryEmail)
		exec(`INSERT INTO allowlist (id, issuer, email, subject, created_at, bound_at) VALUES (?, ?, ?, ?, ?, ?)`,
			entry, issuers[i], entryEmail, fmt.Sprintf("seed-subject-%d", i), created-60, created)
	}
	pending := "al_01SEEDENTRYPENDING00000000"
	s.Entries = append(s.Entries, pending)
	s.Emails = append(s.Emails, "seed-invited@lem.test")
	s.EntryEmails = append(s.EntryEmails, "seed-invited@lem.test")
	exec(`INSERT INTO allowlist (id, issuer, email, created_at) VALUES (?, ?, 'seed-invited@lem.test', ?)`,
		pending, issuers[0], at(-20*24*time.Hour))
	exec(`INSERT INTO workspaces (user_id, revision, state, updated_at) VALUES (?, 7, ?, ?)`, s.Users[0],
		text(`{"tabs":[{"id":"secret-tab-0001"}]}`), at(-3*time.Minute))
	exec(`INSERT INTO login_attempts (cookie_hash, state_hash, nonce_hash, pkce_verifier, issuer_slug, return_to, client_net,
		created_at, expires_at) VALUES (?, ?, ?, ?, 'idp', '/', '203.0.113.0/24', ?, ?)`,
		secret(32), secret(32), secret(32), text("seed-pkce-verifier-never-shown-0001"), at(-time.Minute), at(9*time.Minute))

	states := []string{"confirmed", "confirmed", "pending", "approved", "denied"}
	for i, st := range states {
		e := fmt.Sprintf("e_01SEEDENROLL%013d", i)
		s.Enrollments = append(s.Enrollments, e)
		host := text(fmt.Sprintf("seed-secret-hostname-%d", i))
		addr := fmt.Sprintf("203.0.113.%d", 40+i)
		s.Addresses = append(s.Addresses, addr)
		var tenant, approver, approved, consumed any
		if st != "pending" {
			tenant, approver, approved = s.Tenants[0], s.Users[0], at(-time.Duration(5-i)*time.Hour)
			if i == 1 {
				tenant, approver = s.Tenants[1], s.Users[1]
			}
		}
		if st == "confirmed" {
			consumed = at(-time.Duration(5-i)*time.Hour + time.Minute)
		}
		expires := at(10 * time.Minute)
		if st == "approved" {
			expires = at(-time.Minute)
		}
		exec(`INSERT INTO enrollments (id, device_code_hash, user_code_hash, device_pub, enroll_challenge, hint_hostname, hint_os,
			hint_engine_version, start_ip, start_net, status, tenant_id, approver_user_id, poll_interval, last_poll_at, created_at,
			expires_at, approved_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, 'linux', 'lem-0.1.3', ?, ?, ?, ?, ?, 5, ?, ?, ?, ?, ?)`,
			e, secret(32), secret(32), secret(32), secret(32), host, addr, addr, st, tenant, approver, at(-2*time.Minute),
			at(-time.Duration(6-i)*time.Hour), expires, approved, consumed)
		exec(`INSERT INTO audit_events (at, type, actor_user_id, tenant_id, enrollment_id, client_ip) VALUES (?, ?, ?, ?, ?, ?)`,
			at(-time.Duration(6-i)*time.Hour), "enrollment.started", nil, nil, e, addr)
	}
	for i := range 2 {
		m := fmt.Sprintf("m_01SEEDMACHINE%012d", i)
		alias := fmt.Sprintf("seed-alias-%d", i)
		s.Machines, s.Aliases = append(s.Machines, m), append(s.Aliases, alias)
		status, version := "active", "lem-0.1.3"
		var revoked any
		if i == 1 {
			status, version, revoked, s.Revoked = "revoked", "lem-0.1.4", at(-time.Hour), m
		}
		pub := secret(32)
		owner, tenant := s.Users[i], s.Tenants[i]
		exec(`INSERT INTO machines (id, tenant_id, owner_user_id, alias, public_key, key_version, status, policy_epoch,
			continuity_cur_hash, continuity_pending_hash, enrollment_id, enrolled_at, revoked_at, last_seen_at, engine_version)
			VALUES (?, ?, ?, ?, ?, 1, ?, 3, ?, ?, ?, ?, ?, ?, ?)`, m, tenant, owner, alias, pub, status, secret(32), secret(32),
			s.Enrollments[i], at(-time.Duration(5-i)*time.Hour), revoked, at(-time.Minute), version)
		exec(`INSERT INTO machine_keys (public_key, machine_id, key_version, state, added_at) VALUES (?, ?, 1, 'current', ?)`,
			pub, m, at(-time.Duration(5-i)*time.Hour))
		exec(`INSERT INTO audit_events (at, type, actor_user_id, tenant_id, machine_id, client_ip, alias) VALUES (?, 'machine.enrolled', ?, ?, ?, ?, ?)`,
			at(-time.Duration(5-i)*time.Hour), owner, tenant, m, s.Addresses[i], alias)
		exec(`INSERT INTO inventories (machine_id, state_id, seq, resources, unknown, updated_at) VALUES (?, 'st1', 4, ?, '[]', ?)`, m,
			fmt.Sprintf(`[{"ref":{"kind":"terminal","id":"t1"},"name":"%s","state":"running"},`+
				`{"ref":{"kind":"terminal","id":"t2"},"name":"%s","state":"exited"},`+
				`{"ref":{"kind":"app","id":"a1"},"name":"%s","port":8080,"state":"reachable"}]`,
				text("seed-secret-terminal-name"), text("seed-secret-other-terminal"), text("seed-secret-app-name")), at(-4*time.Minute))
	}
	exec(`INSERT INTO sealed_keys (tenant_id, user_id, generation, key_id) VALUES (?, ?, 1, ?)`, s.Tenants[0], s.Users[0], secret(16))
	exec(`INSERT INTO sealed_docs (tenant_id, user_id, generation, doc, revision, sealed, updated_at) VALUES (?, ?, 1, 'names', 7, ?, ?)`,
		s.Tenants[0], s.Users[0], secret(4096), at(-3*time.Minute))
	exec(`INSERT INTO sealed_wraps (tenant_id, user_id, generation, machine_id, wrap) VALUES (?, ?, 1, ?, ?)`,
		s.Tenants[0], s.Users[0], s.Machines[0], secret(60))
	exec(`INSERT INTO lock_statements (owner_user_id, lock_id, seq, genesis, signed, head, locked) VALUES (?, ?, 1, ?, ?, ?, 1)`,
		s.Users[0], secret(32), secret(129), secret(700), secret(32))
	exec(`INSERT INTO shares (id, owner_user_id, tenant_id, machine_id, resource_id, resource_kind, role, state, lifetime,
		created_at, invite_expires_at, shared_name) VALUES ('shr_01SEEDSHARE000000000000000', ?, ?, ?, 'trm_01SEEDTERMINAL000000000000',
		'terminal', 'terminal.viewer', 'invited', 3600, ?, ?, ?)`, s.Users[0], s.Tenants[0], s.Machines[0], at(-time.Hour),
		at(24*time.Hour), text("seed-secret-shared-name"))
	s.OldName = "seed-old-name-0"
	exec(`INSERT INTO audit_events (at, type, actor_user_id, tenant_id, machine_id, alias, previous_alias)
		VALUES (?, 'machine.renamed', ?, ?, ?, ?, ?)`, at(-90*time.Minute), s.Users[0], s.Tenants[0], s.Machines[0], s.Aliases[0], s.OldName)
	for _, typ := range []string{"enrollment.user_code_flood", "machine.auth_failed", "machine.clone_or_rollback", "session.sign_in_failed"} {
		exec(`INSERT INTO audit_events (at, type, machine_id, client_ip, reason) VALUES (?, ?, ?, '192.0.2.7', 'seed')`,
			at(-30*time.Minute), typ, s.Machines[0])
	}
	exec(`INSERT INTO audit_events (at, type, client_ip, reason) VALUES (?, 'signup.refused', '192.0.2.99', 'not_invited')`, at(-10*time.Minute))
	s.Addresses = append(s.Addresses, "192.0.2.99")
	exec(`INSERT INTO relay_meter (coturn_boot, seq, seen_at) VALUES (?, 41, ?)`, "0123456789abcdef0123456789abcdef", at(-5*time.Second))
	s.OverrideNote = "seed: relay trimmed after a report"
	exec(`INSERT INTO entitlement_overrides (user_id, key, value, set_at, note) VALUES (?, 'relay', 1000000000, ?, ?)`,
		s.Users[0], at(-2*time.Hour), s.OverrideNote)
	exec(`INSERT INTO entitlement_overrides (user_id, key, value, set_at, note) VALUES (?, 'publications', 0, ?, 'seed: suspended')`,
		s.Users[0], at(-2*time.Hour))
	// The first id is one the audit reason can carry (alphanumeric), the second is not.
	s.Reports = []string{"01SEEDREPORT00000000000000", "rpt_seed_1"}
	s.ReportTexts = []string{"seed-report-words: this app phishes", "seed-report-anon: fake login \u202e page"}
	exec(`INSERT INTO reports (id, created_at, reporter_user_id, subject_user_id, reason, text) VALUES (?, ?, ?, ?, 'phishing', ?)`,
		s.Reports[0], at(-3*time.Hour), s.Users[1], s.Users[0], s.ReportTexts[0])
	exec(`INSERT INTO reports (id, created_at, subject_grant_id, reason, text) VALUES (?, ?, 'g_seed_grant', 'other', ?)`,
		s.Reports[1], at(-1*time.Hour), s.ReportTexts[1])
	return s
}
