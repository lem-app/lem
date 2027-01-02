// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
	"time"
)

type migration struct {
	version int
	name    string
	sql     string
	// So that a step's comments can be reworded without a database noticing.
	shipped string
}

// Append only: a shipped step's statements are never edited; a change is a new migration.
// Secrets the CP only compares are stored as SHA-256 hashes. The PKCE verifier is kept in
// clear because it must be sent to the token endpoint.
var migrations = []migration{
	{1, "control core: identity, tenants, sessions, machines, enrollment, audit, signing keys", `
CREATE TABLE users (
	id             TEXT PRIMARY KEY,
	issuer         TEXT NOT NULL,
	subject        TEXT NOT NULL,
	email          TEXT NOT NULL DEFAULT '',
	email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
	display_name   TEXT NOT NULL DEFAULT '',
	status         TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
	created_at     INTEGER NOT NULL,
	UNIQUE (issuer, subject)
) STRICT;

CREATE TABLE tenants (
	id          TEXT PRIMARY KEY,
	kind        TEXT NOT NULL CHECK (kind = 'personal'),
	name        TEXT NOT NULL,
	personal_of TEXT NOT NULL UNIQUE REFERENCES users (id),
	created_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE memberships (
	tenant_id  TEXT NOT NULL REFERENCES tenants (id),
	user_id    TEXT NOT NULL REFERENCES users (id),
	role       TEXT NOT NULL CHECK (role = 'owner'),
	created_at INTEGER NOT NULL,
	PRIMARY KEY (tenant_id, user_id)
) STRICT;

CREATE TABLE login_attempts (
	cookie_hash    BLOB PRIMARY KEY,
	state_hash     BLOB NOT NULL,
	nonce_hash     BLOB NOT NULL,
	pkce_verifier  TEXT NOT NULL,
	issuer_slug    TEXT NOT NULL,
	return_to      TEXT NOT NULL,
	step_up_sid    TEXT,
	client_net     TEXT NOT NULL,
	created_at     INTEGER NOT NULL,
	expires_at     INTEGER NOT NULL
) STRICT;
CREATE INDEX login_attempts_net ON login_attempts (client_net, expires_at);

CREATE TABLE sessions (
	token_hash          BLOB PRIMARY KEY,
	sid                 TEXT NOT NULL UNIQUE,
	user_id             TEXT NOT NULL REFERENCES users (id),
	auth_time           INTEGER,
	created_at          INTEGER NOT NULL,
	last_seen_at        INTEGER NOT NULL,
	idle_expires_at     INTEGER NOT NULL,
	absolute_expires_at INTEGER NOT NULL,
	revoked_at          INTEGER
) STRICT;
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE enrollments (
	id                  TEXT PRIMARY KEY,
	device_code_hash    BLOB NOT NULL UNIQUE,
	user_code_hash      BLOB NOT NULL UNIQUE,
	device_pub          BLOB NOT NULL CHECK (length(device_pub) = 32),
	enroll_challenge    BLOB NOT NULL CHECK (length(enroll_challenge) = 32),
	hint_hostname       TEXT NOT NULL DEFAULT '',
	hint_platform       TEXT NOT NULL DEFAULT '',
	start_ip            TEXT NOT NULL,
	start_net           TEXT NOT NULL,
	status              TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'confirmed', 'denied')),
	tenant_id           TEXT REFERENCES tenants (id),
	approver_user_id    TEXT REFERENCES users (id),
	alias               TEXT,
	replaces_machine_id TEXT REFERENCES machines (id),
	poll_interval       INTEGER NOT NULL,
	last_poll_at        INTEGER,
	created_at          INTEGER NOT NULL,
	expires_at          INTEGER NOT NULL,
	approved_at         INTEGER,
	consumed_at         INTEGER
) STRICT;
CREATE INDEX enrollments_pending_net ON enrollments (start_net, status, expires_at);

CREATE TABLE machines (
	id                      TEXT PRIMARY KEY,
	tenant_id               TEXT NOT NULL REFERENCES tenants (id),
	owner_user_id           TEXT NOT NULL REFERENCES users (id),
	alias                   TEXT NOT NULL,
	public_key              BLOB NOT NULL CHECK (length(public_key) = 32),
	key_version             INTEGER NOT NULL CHECK (key_version BETWEEN 1 AND 4294967295),
	status                  TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
	policy_epoch            INTEGER NOT NULL DEFAULT 0 CHECK (policy_epoch >= 0),
	continuity_cur_hash     BLOB,
	continuity_pending_hash BLOB,
	enrollment_id           TEXT NOT NULL REFERENCES enrollments (id),
	enrolled_at             INTEGER NOT NULL,
	revoked_at              INTEGER
) STRICT;
-- The unique index on a machine's public key is the second guard on confirm.
CREATE UNIQUE INDEX machines_public_key ON machines (public_key);
CREATE INDEX machines_tenant ON machines (tenant_id);

-- Every key any machine ever held: a recorded key is never admitted again.
CREATE TABLE machine_keys (
	public_key  BLOB PRIMARY KEY CHECK (length(public_key) = 32),
	machine_id  TEXT NOT NULL REFERENCES machines (id),
	key_version INTEGER NOT NULL,
	state       TEXT NOT NULL CHECK (state IN ('current', 'replaced')),
	added_at    INTEGER NOT NULL,
	UNIQUE (machine_id, key_version)
) STRICT;

CREATE TABLE audit_events (
	id            INTEGER PRIMARY KEY AUTOINCREMENT,
	at            INTEGER NOT NULL,
	type          TEXT NOT NULL,
	actor_user_id TEXT,
	tenant_id     TEXT,
	machine_id    TEXT,
	enrollment_id TEXT,
	session_sid   TEXT,
	kid           TEXT,
	client_ip     TEXT,
	reason        TEXT
) STRICT;
CREATE INDEX audit_events_tenant ON audit_events (tenant_id, id);

-- Metadata only: the private key lives in a file.
CREATE TABLE signing_keys (
	kid          TEXT PRIMARY KEY,
	public_key   BLOB NOT NULL UNIQUE CHECK (length(public_key) = 32),
	state        TEXT NOT NULL CHECK (state IN ('active', 'withdrawn')),
	created_at   INTEGER NOT NULL,
	withdrawn_at INTEGER
) STRICT;
`, "3102034511630e43018994d8b13ed082d2b69ac6094c3d7c724026320a26676e"},
	{2, "enrollment hints as the wire contract names them", `
ALTER TABLE enrollments RENAME COLUMN hint_platform TO hint_os;
ALTER TABLE enrollments ADD COLUMN hint_agent_version TEXT NOT NULL DEFAULT '';
`, "b6d496e223634b44f3330fb8384ab15e936e4878b965900f04bada015396c095"},
	{3, "live side: presence and the inventory cache", `
ALTER TABLE machines ADD COLUMN last_seen_at INTEGER;

-- The control plane's view of a machine, fed by inventory snapshots.
-- resources holds the snapshot's items exactly as the wire contract admitted
-- them (its allowlist: no cwd, argv, paths or bytes); unknown holds the refs
-- that vanished across a state_id change, until dismissed.
CREATE TABLE inventories (
	machine_id TEXT PRIMARY KEY REFERENCES machines (id),
	state_id   TEXT NOT NULL,
	seq        INTEGER NOT NULL CHECK (seq >= 0),
	resources  TEXT NOT NULL,
	unknown    TEXT NOT NULL,
	updated_at INTEGER NOT NULL
) STRICT;
`, "615df7baa3f68404e7ef0c7b4357b4407a10a75b1b075f73885a73b2c5beaa1d"},
	{4, "sessions: the last callback's time, and where and in what the session was signed in", `
-- Re-authentication freshness is the time of the session's last successful
-- callback (its sign-in or a later step-up), not the provider's auth_time.
-- Every existing session gets an explicit value: its sign-in time, which is
-- no later than its last callback, so no session becomes fresher than it was.
-- The default 0 (1970) is never fresh.
ALTER TABLE sessions ADD COLUMN last_auth_at INTEGER NOT NULL DEFAULT 0;
UPDATE sessions SET last_auth_at = created_at;
-- For the list of recent sign-ins: the network the sign-in came from (IPv4
-- /24 or IPv6 /48, never the address) and a browser and OS summary from a
-- fixed vocabulary (never the User-Agent). Unknown for sessions made before
-- this step.
ALTER TABLE sessions ADD COLUMN created_network TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN created_agent TEXT NOT NULL DEFAULT '';
`, "b839a0d500c41e35c5750e90ef4d06d43db14e6d92b070fa6723ad582c829647"},
	{5, "audit: events of a tenant by type and time", `
-- The machine notices read a tenant's machine.enrolled events of the last 14
-- days on every /v1/me, and the approval and re-key events of each: by
-- (tenant_id, type, at), so the read is bounded by the window.
CREATE INDEX audit_events_tenant_type_at ON audit_events (tenant_id, type, at);
`, "de06d0834eb8dc6a4b55b76502478b903a02c0c68842413cb4a83841c97f4e1b"},
	{6, "the sign-up allowlist", `
-- Who may sign up. An entry names its provider by issuer URL, the iss of the
-- identities it admits (a slug is configuration and can be renamed). An (iss,
-- sub) entry has its subject from the start. An email entry has a lower-case
-- address and no subject until its first match, when a conditional update
-- binds it to that identity; from then on only that (iss, sub) matches it,
-- whatever email the provider asserts later. Emails are never used to link
-- accounts.
CREATE TABLE allowlist (
	id         TEXT PRIMARY KEY,
	issuer     TEXT NOT NULL,
	email      TEXT,
	subject    TEXT,
	created_at INTEGER NOT NULL,
	bound_at   INTEGER,
	CHECK (email IS NOT NULL OR subject IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX allowlist_email ON allowlist (issuer, email);
CREATE UNIQUE INDEX allowlist_subject ON allowlist (issuer, subject);
-- Audit events about an entry name it by id, never by its email.
ALTER TABLE audit_events ADD COLUMN allowlist_id TEXT;
-- Refused sign-ups are kept to the newest audit.MaxSignUpRefusals, found
-- by type.
CREATE INDEX audit_events_type ON audit_events (type, id);
`, "638229a47607d31a3fe2fe01526020e30dedb1b22b59ca23ca179bf01b96a3d9"},
	{7, "the relay allowance: handles, monthly usage, meter reports", `
-- relay_handles maps a relay handle, the pseudonym in a TURN username, back
-- to its user; written at every mint, so the meter's reports, which know
-- handles only, are charged to users.
CREATE TABLE relay_handles (
	handle  TEXT PRIMARY KEY CHECK (length(handle) = 16),
	user_id TEXT NOT NULL REFERENCES users (id)
) STRICT;
CREATE INDEX relay_handles_user ON relay_handles (user_id);
-- Relayed bytes per user per UTC month ('YYYY-MM'), in and out at both ends.
CREATE TABLE relay_usage (
	user_id TEXT NOT NULL REFERENCES users (id),
	month   TEXT NOT NULL CHECK (length(month) = 7),
	bytes   INTEGER NOT NULL CHECK (bytes >= 0),
	PRIMARY KEY (user_id, month)
) STRICT;
-- The meter's report streams: one per coturn process (coturn_boot), with
-- the last report counted (seq) and when it arrived. A (coturn_boot, seq)
-- is counted once; seen_at is the meter's liveness, kept across restarts.
CREATE TABLE relay_meter (
	coturn_boot TEXT PRIMARY KEY CHECK (length(coturn_boot) = 32),
	seq         INTEGER NOT NULL CHECK (seq >= 1),
	seen_at     INTEGER NOT NULL
) STRICT;
`, "4ea32f66b98135fff96862d82e70483ff0ddbd5f2aa409cdd473e9ddfa1ceaed"},
	{8, "users: machine notices acknowledged", `
-- The machine-notices banner shows the tenant's machines added or re-keyed
-- after this cursor only: the id of the newest machine.enrolled audit event
-- the user acknowledged ("Dismiss"). Audit ids only grow (AUTOINCREMENT), so
-- two confirmations in one second are told apart, and every later one shows;
-- 0 (never) shows every notice.
ALTER TABLE users ADD COLUMN notices_seen_id INTEGER NOT NULL DEFAULT 0;
`, "0ab3d1c34d6cc2467728514cbc5ccceb01f1f78102fc7fc6ba7b9af2e774bb30"},
	{9, "workspaces: one document per user", `
-- The dashboard's workspace, the same on every device: the tabs (each its own
-- ID, a machine ID, a kind and a resource ID; no names), the layout, the tab
-- in each pane and the pane in focus, as the canonical JSON of
-- workspace_state (wire schema), checked before it is stored. revision counts
-- the user's writes; a write names the revision it read, and is stored only
-- if that is still current. Additive: an older binary refuses this schema
-- (ErrNewerSchema) rather than ignoring it.
CREATE TABLE workspaces (
	user_id    TEXT PRIMARY KEY REFERENCES users (id),
	revision   INTEGER NOT NULL CHECK (revision >= 1),
	state      TEXT NOT NULL,
	updated_at INTEGER NOT NULL
) STRICT;
`, "4f5f5f2cfe22b8bc521641d634cb1250f01d76ffdfcdaad640a12ac43d5960b4"},
	{10, "machines: the agent version of the last hello", `
-- The agent_version of the machine's most recent hello (the wire contract's
-- printable64, checked on intake): display text for the dashboard, kept so an
-- offline machine still shows it. Empty until the machine's agent says hello
-- after this step, and again after a re-key until the new key's agent does.
-- Shown, never acted on: updating stays the owner's lem update.
ALTER TABLE machines ADD COLUMN agent_version TEXT NOT NULL DEFAULT '';
`, "ac270d803d0ab3f1d6e668c6ba8cd91fdc0d9a82424655b0e0469b6a14d1b360"},
	{11, "audit_events: the machine's alias at the event", `
-- A machine's alias can be changed (POST /v1/machines/{id}/rename). Its
-- confirmation (machine.enrolled, machine.key_replaced) records the alias
-- the machine had then, and a rename (machine.renamed) the new one, with
-- the one it replaced in previous_alias: the machine notices name the
-- machine as it was called when it was added or re-keyed, so a rename
-- cannot change what the security trail says. Wire labels only (the audit
-- package checks them); NULL on every other event.
--
-- The confirmations recorded before this step get the machine's alias
-- now, which is the alias they had: there was no rename before it. A
-- confirmation whose machine row is missing stays NULL (the notice joins
-- the machine, so it shows none). Only adds columns and fills them: no
-- constraint, so no existing row can make it fail. The uniqueness of
-- aliases is checked in the writing transactions, not by an index (the
-- comparison folds case as Go does, and existing tenants may hold
-- duplicates from before the rule).
ALTER TABLE audit_events ADD COLUMN alias TEXT;
ALTER TABLE audit_events ADD COLUMN previous_alias TEXT;
UPDATE audit_events SET alias = (SELECT m.alias FROM machines m WHERE m.id = audit_events.machine_id)
	WHERE type IN ('machine.enrolled', 'machine.key_replaced') AND machine_id IS NOT NULL;
`, "bf7d16ebb393dd2c8b35bd2bc8103dc40c7871ecba84d575c03222d91059e182"},
	{12, "the engine: columns and audit reason renamed from agent", `
-- The software on a machine is Lem Engine; "agent" was its earlier name.
-- Steps 9 and 10 keep it, as an applied step's statements never change.
-- RENAME COLUMN keeps each value, type, default and NOT NULL as it is, and no
-- index, view or trigger names these columns, so no existing row can make it
-- fail. The engine's refusal of its approver was audited with the reason
-- 'agent_rejected'; those rows get the code the CP writes from now on, so
-- that one event has one name. Nothing else in the row changes.
ALTER TABLE machines RENAME COLUMN agent_version TO engine_version;
ALTER TABLE enrollments RENAME COLUMN hint_agent_version TO hint_engine_version;
UPDATE audit_events SET reason = 'engine_rejected' WHERE type = 'enrollment.denied' AND reason = 'agent_rejected';
`, "625fbc8e54fb8ed74a0dff49a26fd2d7bf74f7355c4aae0d6e72c2c24b9ca6cf"},
	{13, "entitlements and abuse reports: users.plan, entitlement_overrides, reports", `
-- Entitlements without billing. Every user has a plan; 'free' is the only one
-- the code knows, and a plan it does not know gets the free plan's limits.
-- Existing users get 'free': the limits they have today. Only adds a column
-- with a default and two tables, so no existing row can make it fail.
ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'free';
-- One limit changed for one user by the operator (lem-control admin
-- entitle): the limit's key, its value (-1 is unlimited), when and why.
-- The keys and the unit of each value are the code's
-- (internal/cp/entitlements); a key it does not know is ignored.
CREATE TABLE entitlement_overrides (
	user_id TEXT NOT NULL REFERENCES users (id),
	key     TEXT NOT NULL,
	value   INTEGER NOT NULL CHECK (value >= -1),
	set_at  INTEGER NOT NULL,
	note    TEXT NOT NULL,
	PRIMARY KEY (user_id, key)
) STRICT;
-- Abuse reports, one table for shares and publications, read with lem-control
-- admin reports. The reporter is a user, or NULL for an anonymous visitor;
-- the subject is a user, a grant or both (a grant's ID as text: grants have
-- no table yet). The reason is a category the code checks
-- (store.ReportReasons), not the table, so that sharing can add categories
-- without rebuilding a STRICT table. text is the reporter's own words, kept
-- as given (evidence) and made printable where it is shown.
CREATE TABLE reports (
	id               TEXT PRIMARY KEY,
	created_at       INTEGER NOT NULL,
	reporter_user_id TEXT REFERENCES users (id),
	subject_user_id  TEXT REFERENCES users (id),
	subject_grant_id TEXT,
	reason           TEXT NOT NULL,
	text             TEXT NOT NULL,
	CHECK (subject_user_id IS NOT NULL OR subject_grant_id IS NOT NULL)
) STRICT;
`, "53258596c19f0ba508791697ddb3dda9954a03567f86d7dd24ce1e8f73328ac7"},
	{14, "sharing: shares, the audit's grant columns, a report's legal hold", `
-- One terminal shared with one Lem user. A row is an invitation and, once the
-- owner confirms it and the engine holds the grant, the CP's mirror of that
-- grant, then its history. The engine's own list is the authority; the CP
-- removes from it (policy.revoke grants), and revoke_pending marks a grant
-- the CP ended that the engine has not yet confirmed gone. Times are Unix
-- seconds, as elsewhere. The link token is 32 random bytes kept only as its
-- SHA-256 hash, NULL once the invitation leaves 'invited' (a spent link
-- resolves nothing). invite_email is the lower-cased address an invitation is
-- bound to, NULL for a link-only one, and NULL again 30 days after the share
-- ended. lifetime is the grant's life in seconds once confirmed; not_after is
-- set when it is. Only adds tables, columns with defaults and indexes, so no
-- existing row can make it fail.
CREATE TABLE shares (
	id                TEXT PRIMARY KEY,
	owner_user_id     TEXT NOT NULL REFERENCES users (id),
	tenant_id         TEXT NOT NULL REFERENCES tenants (id),
	machine_id        TEXT NOT NULL REFERENCES machines (id),
	resource_id       TEXT NOT NULL,
	resource_kind     TEXT NOT NULL CHECK (resource_kind IN ('terminal')),
	role              TEXT NOT NULL CHECK (role IN ('terminal.viewer', 'terminal.typist')),
	state             TEXT NOT NULL CHECK (state IN ('invited', 'accepted', 'active', 'declined', 'cancelled',
	                                                 'invite_expired', 'revoked', 'left', 'expired', 'ended')),
	lifetime          INTEGER NOT NULL CHECK (lifetime BETWEEN 1 AND 7776000),
	invite_email      TEXT CHECK (invite_email IS NULL OR (invite_email = lower(invite_email)
	                                                      AND length(invite_email) BETWEEN 3 AND 254)),
	token_hash        BLOB UNIQUE CHECK (token_hash IS NULL OR length(token_hash) = 32),
	grantee_user_id   TEXT REFERENCES users (id),
	created_at        INTEGER NOT NULL,
	invite_expires_at INTEGER NOT NULL,
	accepted_at       INTEGER,
	granted_at        INTEGER,
	not_after         INTEGER,
	ended_at          INTEGER,
	end_reason        TEXT CHECK (end_reason IS NULL OR end_reason IN ('resource_gone', 'machine_removed',
	                                  'lost_on_machine', 'owner_disabled', 'grantee_disabled', 'sharing_off')),
	revoke_pending    INTEGER NOT NULL DEFAULT 0 CHECK (revoke_pending IN (0, 1)),
	CHECK (token_hash IS NULL OR state = 'invited'),
	CHECK (state NOT IN ('accepted', 'active') OR (grantee_user_id IS NOT NULL AND accepted_at IS NOT NULL)),
	CHECK (state <> 'active' OR (granted_at IS NOT NULL AND not_after IS NOT NULL)),
	CHECK ((ended_at IS NULL) = (state IN ('invited', 'accepted', 'active'))),
	CHECK ((end_reason IS NOT NULL) = (state = 'ended')),
	CHECK (revoke_pending = 0 OR state IN ('revoked', 'left', 'expired', 'ended')),
	CHECK (grantee_user_id IS NULL OR grantee_user_id <> owner_user_id)
) STRICT;
CREATE INDEX shares_owner ON shares (owner_user_id, state);
CREATE INDEX shares_owner_created ON shares (owner_user_id, created_at);
CREATE INDEX shares_grantee ON shares (grantee_user_id, state);
CREATE INDEX shares_machine ON shares (machine_id, state);
CREATE INDEX shares_resource ON shares (resource_id, state);
CREATE INDEX shares_invite_email ON shares (invite_email, state);
CREATE INDEX shares_invites_due ON shares (invite_expires_at) WHERE state IN ('invited', 'accepted');
CREATE INDEX shares_active_due ON shares (not_after) WHERE state = 'active';
CREATE INDEX shares_revoke_pending ON shares (machine_id) WHERE revoke_pending = 1;
CREATE INDEX shares_ended_email ON shares (ended_at) WHERE invite_email IS NOT NULL;
-- The share events name the grant, its grantee (a Lem user) and its resource.
-- Identifiers only (the audit package checks them); NULL on every other
-- event.
ALTER TABLE audit_events ADD COLUMN grant_id TEXT;
ALTER TABLE audit_events ADD COLUMN grantee_user_id TEXT;
ALTER TABLE audit_events ADD COLUMN resource_id TEXT;
CREATE INDEX audit_events_grant ON audit_events (grant_id, id) WHERE grant_id IS NOT NULL;
-- The operator's legal hold on a report. A held report is never pruned,
-- whatever its age, until the hold is lifted.
ALTER TABLE reports ADD COLUMN held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1));
`, "0e6404cffe215e06410750a4d77292e92b954a47905cc1df04e691c91cbf7519"},
	{15, "shares: email invitations given on acceptance, and the owner's notice of it", `
-- An invitation addressed to an email gives access when its invitee accepts
-- it, under the owner's session that made it (signed in again just before),
-- and only while that session is live. NULL for a link-only invitation, and
-- cleared once the share leaves accepted (or with the address, whichever
-- comes first).
ALTER TABLE shares ADD COLUMN invite_sid TEXT
	CHECK (invite_sid IS NULL OR (invite_email IS NOT NULL AND length(invite_sid) BETWEEN 1 AND 128));
-- When a share was given on its acceptance: the owner is told (a notice
-- on Home, kept until the owner dismisses it or the share is no longer
-- active). NULL for a share the owner confirmed, and once dismissed.
ALTER TABLE shares ADD COLUMN owner_notice_at INTEGER
	CHECK (owner_notice_at IS NULL OR owner_notice_at > 0);
`, "5cf2c97c623ba9aa27fecaeff03cee9f62c2501c1d3cd8ffb573debd13f8bfec"},
	{16, "shares: apps (Can use) and a held grant", `
-- An app can be shared, with the role app.user (Can use), and an active app
-- share can be held: its engine reports that a program other than the one
-- pinned for guests serves the app's port. SQLite cannot change a CHECK, so
-- the table is rebuilt in this one transaction: the same columns in the same
-- order, with the same constraints but for the resource kind and the role,
-- which go together, plus held. Every row is copied as it is; the old table
-- goes and the new one takes its name; its ten indexes are made again. No
-- table, index, trigger or view refers to shares (reports.subject_grant_id
-- and audit_events.grant_id carry no foreign key), so nothing else changes.
CREATE TABLE shares_v16 (
	id                TEXT PRIMARY KEY,
	owner_user_id     TEXT NOT NULL REFERENCES users (id),
	tenant_id         TEXT NOT NULL REFERENCES tenants (id),
	machine_id        TEXT NOT NULL REFERENCES machines (id),
	resource_id       TEXT NOT NULL,
	resource_kind     TEXT NOT NULL CHECK (resource_kind IN ('terminal', 'app')),
	role              TEXT NOT NULL CHECK (role IN ('terminal.viewer', 'terminal.typist', 'app.user')),
	state             TEXT NOT NULL CHECK (state IN ('invited', 'accepted', 'active', 'declined', 'cancelled',
	                                                 'invite_expired', 'revoked', 'left', 'expired', 'ended')),
	lifetime          INTEGER NOT NULL CHECK (lifetime BETWEEN 1 AND 7776000),
	invite_email      TEXT CHECK (invite_email IS NULL OR (invite_email = lower(invite_email)
	                                                      AND length(invite_email) BETWEEN 3 AND 254)),
	token_hash        BLOB UNIQUE CHECK (token_hash IS NULL OR length(token_hash) = 32),
	grantee_user_id   TEXT REFERENCES users (id),
	created_at        INTEGER NOT NULL,
	invite_expires_at INTEGER NOT NULL,
	accepted_at       INTEGER,
	granted_at        INTEGER,
	not_after         INTEGER,
	ended_at          INTEGER,
	end_reason        TEXT CHECK (end_reason IS NULL OR end_reason IN ('resource_gone', 'machine_removed',
	                                  'lost_on_machine', 'owner_disabled', 'grantee_disabled', 'sharing_off')),
	revoke_pending    INTEGER NOT NULL DEFAULT 0 CHECK (revoke_pending IN (0, 1)),
	invite_sid        TEXT
		CHECK (invite_sid IS NULL OR (invite_email IS NOT NULL AND length(invite_sid) BETWEEN 1 AND 128)),
	owner_notice_at   INTEGER
		CHECK (owner_notice_at IS NULL OR owner_notice_at > 0),
	-- An active app share's engine reports its grant held: NULL otherwise,
	-- and cleared by every change of state.
	held              TEXT CHECK (held IS NULL OR (held = 'listener_changed' AND state = 'active'
	                                                AND resource_kind = 'app')),
	CHECK ((resource_kind = 'terminal') = (role <> 'app.user')),
	CHECK (token_hash IS NULL OR state = 'invited'),
	CHECK (state NOT IN ('accepted', 'active') OR (grantee_user_id IS NOT NULL AND accepted_at IS NOT NULL)),
	CHECK (state <> 'active' OR (granted_at IS NOT NULL AND not_after IS NOT NULL)),
	CHECK ((ended_at IS NULL) = (state IN ('invited', 'accepted', 'active'))),
	CHECK ((end_reason IS NOT NULL) = (state = 'ended')),
	CHECK (revoke_pending = 0 OR state IN ('revoked', 'left', 'expired', 'ended')),
	CHECK (grantee_user_id IS NULL OR grantee_user_id <> owner_user_id)
) STRICT;
INSERT INTO shares_v16 (id, owner_user_id, tenant_id, machine_id, resource_id, resource_kind, role, state, lifetime,
	invite_email, token_hash, grantee_user_id, created_at, invite_expires_at, accepted_at, granted_at, not_after,
	ended_at, end_reason, revoke_pending, invite_sid, owner_notice_at, held)
SELECT id, owner_user_id, tenant_id, machine_id, resource_id, resource_kind, role, state, lifetime,
	invite_email, token_hash, grantee_user_id, created_at, invite_expires_at, accepted_at, granted_at, not_after,
	ended_at, end_reason, revoke_pending, invite_sid, owner_notice_at, NULL
FROM shares ORDER BY rowid;
DROP TABLE shares;
ALTER TABLE shares_v16 RENAME TO shares;
CREATE INDEX shares_owner ON shares (owner_user_id, state);
CREATE INDEX shares_owner_created ON shares (owner_user_id, created_at);
CREATE INDEX shares_grantee ON shares (grantee_user_id, state);
CREATE INDEX shares_machine ON shares (machine_id, state);
CREATE INDEX shares_resource ON shares (resource_id, state);
CREATE INDEX shares_invite_email ON shares (invite_email, state);
CREATE INDEX shares_invites_due ON shares (invite_expires_at) WHERE state IN ('invited', 'accepted');
CREATE INDEX shares_active_due ON shares (not_after) WHERE state = 'active';
CREATE INDEX shares_revoke_pending ON shares (machine_id) WHERE revoke_pending = 1;
CREATE INDEX shares_ended_email ON shares (ended_at) WHERE invite_email IS NOT NULL;
`, "304bb956ebb71e8c9dd256cb0e1e2aa3041cca502bc9b3b2fafa50a8abd194fc"},
	{17, "tab sessions: resources in their own tab", `
-- A resource open in its own tab. One live row per parent session and t host;
-- a later open under the same parent re-keys it. The row holds no secret: the
-- current key's thumbprint (jkt) and public key (0x04 || X || Y). Ended rows
-- are kept 30 days so a tab loaded later learns why; share_id is a guest's,
-- whose copy is always off.
CREATE TABLE tab_sessions (
	id           TEXT PRIMARY KEY,
	parent_sid   TEXT NOT NULL REFERENCES sessions (sid),
	user_id      TEXT NOT NULL REFERENCES users (id),
	machine_id   TEXT NOT NULL,
	resource_id  TEXT NOT NULL,
	share_id     TEXT,
	host         TEXT NOT NULL,
	jkt          TEXT NOT NULL,
	public_key   BLOB NOT NULL,
	copy         TEXT NOT NULL CHECK (copy IN ('off', 'ask', 'allow')),
	created_at   INTEGER NOT NULL,
	last_used_at INTEGER NOT NULL,
	ended_at     INTEGER,
	end_reason   TEXT CHECK (end_reason IN ('signed_out', 'expired', 'share_ended', 'gone', 'replaced')),
	CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
	CHECK (share_id IS NULL OR copy = 'off')
) STRICT;
CREATE UNIQUE INDEX tab_sessions_live ON tab_sessions (parent_sid, host) WHERE ended_at IS NULL;
CREATE INDEX tab_sessions_share ON tab_sessions (share_id) WHERE ended_at IS NULL AND share_id IS NOT NULL;
CREATE INDEX tab_sessions_machine ON tab_sessions (machine_id) WHERE ended_at IS NULL;
CREATE INDEX tab_sessions_host ON tab_sessions (host);
CREATE INDEX tab_sessions_ended ON tab_sessions (ended_at) WHERE ended_at IS NOT NULL;
CREATE INDEX tab_sessions_parent_ended ON tab_sessions (parent_sid) WHERE end_reason IN ('replaced', 'gone');
-- Every key a row has held, the current one included, kept as long as the
-- row: a superseded key is answered rekeyed, never unknown.
CREATE TABLE tab_session_keys (
	host           TEXT NOT NULL,
	jkt            TEXT NOT NULL,
	tab_session_id TEXT NOT NULL REFERENCES tab_sessions (id) ON DELETE CASCADE,
	public_key     BLOB NOT NULL,
	added_at       INTEGER NOT NULL,
	PRIMARY KEY (host, jkt)
) STRICT;
CREATE INDEX tab_session_keys_tab ON tab_session_keys (tab_session_id);
`, "8088f9d0982198e5b76f42bfde2b48dc161d0f4ef184811dd2751362ff5a0e7a"},
	{18, "relay: an own and a shared pool per user", `
-- Each user relays from two pools, own (connections to the user's own
-- machines) and shared (every connection through a share), each with its own
-- TURN handle and its own monthly allowance, so a hostile shared app spends
-- the shared pool only. Every handle recorded before this step is an own
-- handle (the only kind minted until now), and every byte counted before it
-- was counted to the own pool: the DEFAULT and the copy say so, and the own
-- pool's usage this month is unchanged. relay_usage is rebuilt with the pool
-- in its key (nothing references it; its rows are copied whole, so none can
-- fail a check they passed).
ALTER TABLE relay_handles ADD COLUMN pool TEXT NOT NULL DEFAULT 'own' CHECK (pool IN ('own', 'shared'));
CREATE TABLE relay_usage_pooled (
	user_id TEXT NOT NULL REFERENCES users (id),
	pool    TEXT NOT NULL CHECK (pool IN ('own', 'shared')),
	month   TEXT NOT NULL CHECK (length(month) = 7),
	bytes   INTEGER NOT NULL CHECK (bytes >= 0),
	PRIMARY KEY (user_id, pool, month)
) STRICT;
INSERT INTO relay_usage_pooled (user_id, pool, month, bytes) SELECT user_id, 'own', month, bytes FROM relay_usage;
DROP TABLE relay_usage;
ALTER TABLE relay_usage_pooled RENAME TO relay_usage;
-- An operator's relay override, set when a user had one pool, applies to
-- the new shared pool too (relay_shared, the shared pool's key): a user cut
-- to relay=0 must not relay through shares at the plan's allowance, and a
-- user given more keeps it there as well. Same value and time, the note
-- saying where it came from. A relay_shared row already there (an admin
-- command that knew the key may have set one) is the operator's and is
-- kept: OR IGNORE, so it never makes the step, and the start, fail.
INSERT OR IGNORE INTO entitlement_overrides (user_id, key, value, set_at, note)
	SELECT user_id, 'relay_shared', value, set_at, 'migration 18, from relay: ' || note
	FROM entitlement_overrides WHERE key = 'relay';
`, "9b31ef892fc6f842227fcbf369e3faf55997df84ea8640f1776bef8f46c7ae9d"},
	{19, "identities: more than one sign-in provider per user", `
-- A user signs in with one or more identities, at most one per issuer, and
-- an identity belongs to at most one user: the primary key and the unique
-- pair say so. Identities are attached only by a signed-in user (never by a
-- matching email). Each existing user's (issuer, subject), email and its
-- verified flag are copied as its one identity, created when the user was:
-- every sign-in that worked before works the same after. users.issuer and
-- users.subject stay, always naming one of the user's identities.
CREATE TABLE user_identities (
	issuer         TEXT NOT NULL,
	subject        TEXT NOT NULL,
	user_id        TEXT NOT NULL REFERENCES users (id),
	email          TEXT NOT NULL DEFAULT '',
	email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
	created_at     INTEGER NOT NULL,
	PRIMARY KEY (issuer, subject),
	UNIQUE (user_id, issuer)
) STRICT;
INSERT INTO user_identities (issuer, subject, user_id, email, email_verified, created_at)
	SELECT issuer, subject, id, email, email_verified, created_at FROM users;
-- The issuer a session signed in at, so that disconnecting an identity ends
-- its sessions. Every session so far signed in with its user's one identity.
ALTER TABLE sessions ADD COLUMN issuer TEXT NOT NULL DEFAULT '';
UPDATE sessions SET issuer = (SELECT u.issuer FROM users u WHERE u.id = sessions.user_id);
-- A sign-in started from Settings to connect a provider: the session it
-- must come back to. No attempt in flight has one.
ALTER TABLE login_attempts ADD COLUMN link_sid TEXT;
`, "6d09453bcb39da79d4da11e1cbe88d1a7dc7d9c388146bb2f586123282e9d7e6"},
	{20, "sealed documents, and a share's own name", `
-- What a user's browsers seal before they send it: the names, and the layout
-- (workspace), both under one key, which is wrapped once for each of the user's
-- machines. The control plane has no key to any of it. key_id and generation
-- are in the clear: they say which key, so that a document under another one,
-- which nobody could open, is not stored.
-- A key that a newer one replaces is kept with all that is under it: a machine
-- that was off, or a browser that kept the key, may be all that opens it.
CREATE TABLE sealed_keys (
	tenant_id   TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
	user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	generation  INTEGER NOT NULL CHECK (generation >= 1),
	key_id      BLOB NOT NULL CHECK (length(key_id) = 16),
	replaced_at INTEGER,
	PRIMARY KEY (tenant_id, user_id, generation)
) STRICT;
CREATE UNIQUE INDEX sealed_keys_current ON sealed_keys (tenant_id, user_id) WHERE replaced_at IS NULL;
-- revision counts the writes, on from one key to the next; a write names the
-- revision it read, and is stored only if that is still current.
CREATE TABLE sealed_docs (
	tenant_id  TEXT NOT NULL,
	user_id    TEXT NOT NULL,
	generation INTEGER NOT NULL,
	doc        TEXT NOT NULL CHECK (doc IN ('names', 'workspace')),
	revision   INTEGER NOT NULL CHECK (revision >= 1),
	sealed     BLOB NOT NULL CHECK (length(sealed) IN (4096, 8192, 16384, 32768)
		OR doc = 'names' AND length(sealed) IN (65536, 131072)),
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (tenant_id, user_id, generation, doc),
	FOREIGN KEY (tenant_id, user_id, generation)
		REFERENCES sealed_keys (tenant_id, user_id, generation) ON DELETE CASCADE
) STRICT;
-- A row each, not the set as it came, so that a removed machine's goes with it.
CREATE TABLE sealed_wraps (
	tenant_id  TEXT NOT NULL,
	user_id    TEXT NOT NULL,
	generation INTEGER NOT NULL,
	machine_id TEXT NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
	wrap       BLOB NOT NULL CHECK (length(wrap) BETWEEN 1 AND 256),
	PRIMARY KEY (tenant_id, user_id, generation, machine_id),
	FOREIGN KEY (tenant_id, user_id, generation)
		REFERENCES sealed_keys (tenant_id, user_id, generation) ON DELETE CASCADE
) STRICT;
CREATE INDEX sealed_wraps_machine ON sealed_wraps (machine_id);
-- What the owner calls the terminal or app towards the people they share it
-- with. The control plane can read it, as those people can: a guest has no key
-- to anything sealed. Kept only while the share is invited, accepted or active.
-- The label the machine last reported is the name a live share has until now.
-- Each item is parsed by itself: reading them all out of the whole inventory
-- takes seconds on a large one, and every other write waits.
ALTER TABLE shares ADD COLUMN shared_name TEXT
	CHECK (shared_name IS NULL OR length(CAST(shared_name AS BLOB)) BETWEEN 1 AND 64);
UPDATE shares SET shared_name = (
	SELECT json_extract(r.item, '$.label')
	FROM (SELECT CASE e.type WHEN 'object' THEN e.value ELSE '{}' END AS item
		FROM inventories i, json_each(CASE WHEN json_valid(i.resources) THEN i.resources ELSE '[]' END) e
		WHERE i.machine_id = shares.machine_id) r
	WHERE json_extract(r.item, '$.ref.id') = shares.resource_id
		AND json_extract(r.item, '$.ref.kind') = shares.resource_kind
		AND json_type(r.item, '$.label') = 'text'
		AND length(CAST(json_extract(r.item, '$.label') AS BLOB)) BETWEEN 1 AND 64
	LIMIT 1)
	WHERE ended_at IS NULL;
-- A trigger and not a CHECK: a control plane of the version before may still be
-- running, and does not know the column. A CHECK would refuse its end of a
-- share, and leave a guest with access the owner took away.
CREATE TRIGGER shares_ended_name AFTER UPDATE OF state ON shares
	WHEN NEW.ended_at IS NOT NULL AND NEW.shared_name IS NOT NULL
BEGIN
	UPDATE shares SET shared_name = NULL WHERE id = NEW.id;
END;
`, "2c7e61f70b55688fe8009a4f6f99bb61d35617a062abdce9caad179cc216b146"},
	{21, "short sessions", `
-- A session in a browser the person does not trust ends sooner. Every session
-- so far is a long one and stays so.
-- A control plane of the version before may still be running, and does not know
-- the column: the default lets it go on signing people in, to long sessions.
ALTER TABLE sessions ADD COLUMN short INTEGER NOT NULL DEFAULT 0 CHECK (short IN (0, 1));
-- Until when the person can answer that they trust the browser. An answer uses
-- it up, so that whoever comes next cannot give another.
ALTER TABLE sessions ADD COLUMN trust_until INTEGER;
`, "67f00bf9abe8c1ddc6ef8bf2bf9481a9c84e36db6e6d7bcd594b0c5268d495a1"},
	{22, "tabs of short sessions", `
-- What the shell keeps only as long as the browser runs, hashed. While the
-- session is short a tab's key opens nothing without it; null opens nothing
-- there either.
ALTER TABLE tab_sessions ADD COLUMN run_hash BLOB;
-- How often the person said they do not trust the browser. A tab whose code was
-- made before the last time is not opened.
-- The version before may still be running and counts none: the default lets it
-- go on signing people in.
ALTER TABLE sessions ADD COLUMN untrusts INTEGER NOT NULL DEFAULT 0;
`, "bd36b815d8cba453b07886ea62b8a7a22ffa023bf72fffb4caa14bc897a4958e"},
	{23, "inventories: no readable name", `
-- What a machine calls its terminals and apps is kept only as it sealed it.
UPDATE inventories SET resources = CASE WHEN json_valid(resources) THEN (
	SELECT json_group_array(json_set(e.value, '$.label',
		CASE json_extract(e.value, '$.ref.kind') WHEN 'app' THEN 'App' ELSE 'Terminal' END))
	FROM json_each(inventories.resources) e WHERE e.type = 'object') ELSE '[]' END;
`, "65823d0f749366b0563a689fae4163c5ef400c3a770aa7ac2fdba33dd1c390ba"},
	{24, "a copy of each lock's signed statements", `
-- What the owner's machines hold of a lock, byte for byte, for those that were
-- off. The key has no place for a second history of one lock. head and locked
-- are read out of the statement once it is verified.
CREATE TABLE lock_statements (
	owner_user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	lock_id       BLOB NOT NULL CHECK (length(lock_id) = 32),
	seq           INTEGER NOT NULL CHECK (seq >= 1),
	genesis       BLOB CHECK ((genesis IS NOT NULL) = (seq = 1)),
	signed        BLOB NOT NULL,
	head          BLOB NOT NULL CHECK (length(head) = 32),
	locked        INTEGER NOT NULL CHECK (locked IN (0, 1)),
	PRIMARY KEY (owner_user_id, lock_id, seq)
) STRICT;
-- The statement each machine has got to. A machine on another history of the lock
-- has no place here: it stays at the last one that both share.
CREATE TABLE lock_machines (
	machine_id    TEXT PRIMARY KEY REFERENCES machines (id) ON DELETE CASCADE,
	owner_user_id TEXT NOT NULL,
	lock_id       BLOB NOT NULL,
	seq           INTEGER NOT NULL,
	FOREIGN KEY (owner_user_id, lock_id, seq)
		REFERENCES lock_statements (owner_user_id, lock_id, seq) ON DELETE CASCADE
) STRICT;
CREATE INDEX lock_machines_statement ON lock_machines (owner_user_id, lock_id, seq);
`, "f49d2994709ac6649006402a1ded668b62b341f8caf373551e2042142c720c23"},
	{25, "machines reaching each other: access to end, and a relay pool", `
-- What each machine last said of the other machines' access to its services, so
-- that its owner sees it, and takes it away, while the machine is off. item is
-- the report's row as the wire contract admitted it, which names nothing in the
-- clear. revoked_at is when the owner took it away: the machine may still hold it.
-- It gives nobody access: the machine alone decides that.
CREATE TABLE machine_grants (
	machine_id         TEXT NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
	grant_id           TEXT NOT NULL,
	grantee_machine_id TEXT NOT NULL,
	item               TEXT NOT NULL,
	revoked_at         INTEGER,
	PRIMARY KEY (machine_id, grant_id)
) STRICT;
CREATE INDEX machine_grants_grantee ON machine_grants (grantee_machine_id);
CREATE INDEX machine_grants_revoked ON machine_grants (revoked_at) WHERE revoked_at IS NOT NULL;
-- A third pool, machines: what a user's machines relay to each other, apart from
-- what the user's own connections need. SQLite changes no check in place, so both
-- tables are made anew and their rows copied whole.
CREATE TABLE relay_handles_pooled (
	handle  TEXT PRIMARY KEY CHECK (length(handle) = 16),
	user_id TEXT NOT NULL REFERENCES users (id),
	pool    TEXT NOT NULL DEFAULT 'own' CHECK (pool IN ('own', 'shared', 'machines'))
) STRICT;
INSERT INTO relay_handles_pooled (handle, user_id, pool) SELECT handle, user_id, pool FROM relay_handles;
DROP TABLE relay_handles;
ALTER TABLE relay_handles_pooled RENAME TO relay_handles;
CREATE INDEX relay_handles_user ON relay_handles (user_id);
CREATE TABLE relay_usage_pooled (
	user_id TEXT NOT NULL REFERENCES users (id),
	pool    TEXT NOT NULL CHECK (pool IN ('own', 'shared', 'machines')),
	month   TEXT NOT NULL CHECK (length(month) = 7),
	bytes   INTEGER NOT NULL CHECK (bytes >= 0),
	PRIMARY KEY (user_id, pool, month)
) STRICT;
INSERT INTO relay_usage_pooled (user_id, pool, month, bytes) SELECT user_id, pool, month, bytes FROM relay_usage;
DROP TABLE relay_usage;
ALTER TABLE relay_usage_pooled RENAME TO relay_usage;
-- As migration 18 did for the shared pool: a user cut to relay=0 must not relay
-- between machines at the plan's allowance. A row already there is kept.
INSERT OR IGNORE INTO entitlement_overrides (user_id, key, value, set_at, note)
	SELECT user_id, 'relay_machines', value, set_at, 'migration 25, from relay: ' || note
	FROM entitlement_overrides WHERE key = 'relay';
`, "fbf16c3b9a508b86b704d5764ace9cd494d4ff4c256f57b79a9a31a115989952"},
	{26, "the owner's list of the machines in their network", `
-- The newest list of the machines in the owner's network for a lock, as a
-- passkey signed it and a machine took it. It gives nobody access: each machine
-- checks the signature itself. state_seq is the statement of the copy whose
-- state it was found good in, so the list goes with the copy. lapsed: a later
-- statement took away the origin it was signed at. It counts for nothing then,
-- but no list with a lower number takes its place.
CREATE TABLE lock_rosters (
	owner_user_id TEXT NOT NULL,
	lock_id       BLOB NOT NULL,
	state_seq     INTEGER NOT NULL,
	seq           INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 4294967295),
	head          BLOB NOT NULL CHECK (length(head) = 32),
	signed        BLOB NOT NULL,
	lapsed        INTEGER NOT NULL CHECK (lapsed IN (0, 1)),
	PRIMARY KEY (owner_user_id, lock_id),
	FOREIGN KEY (owner_user_id, lock_id, state_seq)
		REFERENCES lock_statements (owner_user_id, lock_id, seq) ON DELETE CASCADE
) STRICT;
`, "cbce28e3db9e7747a6446d2dc4326877dd3265b81e8f21edd26c18140ecb2a31"},
}

// Steps whose old values must not stay in the file's free pages either. Each can run twice.
var erasing = map[int]bool{23: true}

func checksum(m migration) []byte {
	if m.shipped == "" {
		return textChecksum(m)
	}
	b, err := hex.DecodeString(m.shipped)
	if err != nil || len(b) != sha256.Size {
		panic(fmt.Sprintf("store: migration %d: shipped checksum %q is not a hex sha256", m.version, m.shipped))
	}
	return b
}

func textChecksum(m migration) []byte {
	h := sha256.Sum256([]byte(m.name + "\x00" + m.sql))
	return h[:]
}

func Latest() int { return migrations[len(migrations)-1].version }

var ErrNewerSchema = errors.New("store: database schema is newer than this binary")

var ErrSchemaHistory = errors.New("store: applied migration differs from this binary's")

func migrate(ctx context.Context, db *sql.DB, steps []migration) error {
	if _, err := db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
		version    INTEGER PRIMARY KEY,
		name       TEXT NOT NULL,
		checksum   BLOB NOT NULL,
		applied_at INTEGER NOT NULL
	) STRICT`); err != nil {
		return fmt.Errorf("store: create schema_migrations: %w", err)
	}
	applied := map[int][]byte{}
	rows, err := db.QueryContext(ctx, `SELECT version, checksum FROM schema_migrations ORDER BY version`)
	if err != nil {
		return fmt.Errorf("store: read schema_migrations: %w", err)
	}
	maxApplied := 0
	for rows.Next() {
		var v int
		var sum []byte
		if err := rows.Scan(&v, &sum); err != nil {
			rows.Close()
			return fmt.Errorf("store: read schema_migrations: %w", err)
		}
		applied[v] = sum
		maxApplied = max(maxApplied, v)
	}
	if err := rows.Close(); err != nil {
		return fmt.Errorf("store: read schema_migrations: %w", err)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("store: read schema_migrations: %w", err)
	}
	if len(steps) > 0 && maxApplied > steps[len(steps)-1].version {
		return ErrNewerSchema
	}
	for i, m := range steps {
		if m.version != i+1 {
			return fmt.Errorf("store: migration %d is numbered %d", i+1, m.version)
		}
		if sum, ok := applied[m.version]; ok {
			if string(sum) != string(checksum(m)) {
				return fmt.Errorf("%w: version %d", ErrSchemaHistory, m.version)
			}
			continue
		}
		if erasing[m.version] {
			if err := erase(ctx, db, m); err != nil {
				return err
			}
		}
		if err := applyOne(ctx, db, m); err != nil {
			return err
		}
	}
	return nil
}

// VACUUM cannot run in applyOne's transaction. It comes before the step is recorded, so that one cut
// short is done again.
func erase(ctx context.Context, db *sql.DB, m migration) error {
	fail := func(err error) error {
		return fmt.Errorf("store: migration %d (%s): erase: %w", m.version, m.name, err)
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		return fail(err)
	}
	defer conn.Close()
	var file string
	if err := conn.QueryRowContext(ctx, `SELECT file FROM pragma_database_list WHERE name = 'main'`).Scan(&file); err != nil {
		return fail(err)
	}
	// VACUUM's copy is as large as the database: too large for the container's memory or its /tmp.
	dir := strings.ReplaceAll(filepath.Dir(file), "'", "''")
	if _, err := conn.ExecContext(ctx, m.sql+`
		PRAGMA temp_store_directory = '`+dir+`';
		VACUUM;
		PRAGMA temp_store_directory = '';`); err != nil {
		return fail(err)
	}
	if err := emptied(ctx, openRetries*openRetryEvery, checkpointWait, func() (busy, frames int, err error) {
		return checkpoint(ctx, conn)
	}); err != nil {
		return fail(err)
	}
	return nil
}

// checkpoint moves the WAL into the database and empties it. SQLite gives no count of frames, but -1,
// where another checkpoint is under way.
func checkpoint(ctx context.Context, conn *sql.Conn) (busy, frames int, err error) {
	var moved int
	err = conn.QueryRowContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &frames, &moved)
	return
}

// emptied asks for a checkpoint until nothing is left in the WAL. It gives up once a reader has kept the
// WAL for patience, or checkpoints of other processes have taken wait.
func emptied(ctx context.Context, patience, wait time.Duration, checkpoint func() (busy, frames int, err error)) error {
	began, said := time.Now(), false
	for start := began; ; {
		busy, frames, err := checkpoint()
		switch {
		case err != nil:
			return err
		case busy == 0:
			return nil
		case frames < 0 && time.Since(began) >= wait:
			return fmt.Errorf("another process has been checkpointing the database for %v, so its WAL may still have the old values: end it and start again", wait)
		case frames < 0:
			if !said {
				slog.Warn("store: waiting while another process checkpoints the database", "at_most", wait)
				said = true
			}
			start = time.Now()
		case time.Since(start) >= patience:
			return errors.New("another process is reading the database, so its WAL still has the old values: end it and start again")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(openRetryEvery):
		}
	}
}

func applyOne(ctx context.Context, db *sql.DB, m migration) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: migration %d: %w", m.version, err)
	}
	defer tx.Rollback() //nolint:errcheck // a no-op after Commit
	// Another process may have applied it since migrate read the history: the transaction holds
	// the write lock (_txlock=immediate), so this second look is the one that counts.
	var sum []byte
	switch err := tx.QueryRowContext(ctx, `SELECT checksum FROM schema_migrations WHERE version = ?`,
		m.version).Scan(&sum); {
	case err == nil:
		if string(sum) != string(checksum(m)) {
			return fmt.Errorf("%w: version %d", ErrSchemaHistory, m.version)
		}
		return nil
	case !errors.Is(err, sql.ErrNoRows):
		return fmt.Errorf("store: migration %d: %w", m.version, err)
	}
	if _, err := tx.ExecContext(ctx, m.sql); err != nil {
		return fmt.Errorf("store: migration %d (%s): %w", m.version, m.name, err)
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, unixepoch())`,
		m.version, m.name, checksum(m)); err != nil {
		return fmt.Errorf("store: migration %d: record: %w", m.version, err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: migration %d: commit: %w", m.version, err)
	}
	return nil
}
