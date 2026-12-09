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

// The admin API's responses (docs/design/admin.md §6, ADR-0012). The Go
// side is internal/cp/adminweb (api.go); the two are kept field for field.
// Times are Unix milliseconds UTC; sizes are bytes; null means unknown or
// never. Every response carries now_ms, the server's clock, which relative
// times are computed from.
//
// Beside every user id is that user's email, and beside every machine id
// that machine's name (the operator's decisions of 2026-12-06), in a field
// named for the id: owner_email beside owner_user_id, machine_name beside
// machine_id. "" when the user or machine is gone, or the id is "".

export type Ms = number;

export interface Paged<T> {
  now_ms: Ms;
  items: T[];
  total: number;
  offset: number;
  limit: number;
}

export type AttentionLevel = 'critical' | 'warning' | 'info';

export interface Attention {
  level: AttentionLevel;
  code: string;
  /** One sentence, the operator's language. */
  title: string;
  count: number;
  /** An admin path: /admin/relay, /admin/audit?group=security, ... */
  link: string;
}

export type MeterState = 'ok' | 'fail_closed' | 'alert' | 'off';

export interface Meter {
  state: MeterState;
  reason: string;
  last_report_ms: Ms | null;
}

export interface LiveCounts {
  engines: number;
  browsers: number;
  connections: number;
  relay_only: number;
  operations: number;
}

export interface Daily {
  day: string; // YYYY-MM-DD (UTC)
  new_users: number;
  sign_ins: number;
  machines_enrolled: number;
}

export interface Service {
  public_origin: string;
  version: string;
  commit: string;
  latest_engine_version: string; // "" when this build is not a release
  started_ms: Ms;
  signup: 'allowlist' | 'open';
}

export interface Overview {
  now_ms: Ms;
  window: '24h' | '7d' | '30d';
  service: Service;
  attention: Attention[];
  users: {
    total: number;
    active: number;
    disabled: number;
    new_in_window: number;
    signed_in_in_window: number;
  };
  machines: { active: number; online: number; removed: number; enrolled_in_window: number; behind: number };
  live: LiveCounts;
  relay: {
    enabled: boolean;
    /** The plan's allowances (-1 unlimited): own machines, and what is
     * shared with users (ADR-0015 §8.4). */
    allowance_bytes: number;
    shared_allowance_bytes: number;
    budget_bytes: number | null;
    month: string; // YYYY-MM
    month_bytes: number;
    projected_bytes: number | null;
    users_over: number;
    users_near: number;
    meter: Meter;
  };
  enrollments: { pending: number; denied_in_window: number };
  signups: { refused_in_window: number };
  reports: { in_window: number; total: number };
  daily: Daily[];
  /** True when event counts stopped at the newest 100,000 audit events. */
  events_truncated: boolean;
}

export type UserStatus = 'active' | 'disabled';

export interface UserRow {
  id: string;
  /** The user's email ("" when the provider sent none). */
  email: string;
  provider: string; // the issuer's slug, or its URL when no longer configured
  status: UserStatus;
  created_ms: Ms;
  last_seen_ms: Ms | null;
  machines: number;
  sessions_live: number;
  relay_month_bytes: number;
  /** The user's plan ("free", ...). */
  plan: string;
}

export interface AuditEvent {
  id: number;
  at_ms: Ms;
  type: string;
  actor_user_id: string;
  actor_email: string;
  tenant_id: string;
  machine_id: string;
  /** The machine's name now. */
  machine_name: string;
  enrollment_id: string;
  session_sid: string;
  kid: string;
  entry_id: string;
  /** In lists: the network (/24 or /48). On a user's or machine's page: the address. */
  client: string;
  reason: string;
  /** The machine's name at the event: only on a user's or machine's page;
   * "" in the audit log. */
  alias: string;
  previous_alias: string;
}

export interface SessionRow {
  sid: string;
  created_ms: Ms;
  last_seen_ms: Ms;
  last_auth_ms: Ms;
  idle_expires_ms: Ms;
  absolute_expires_ms: Ms;
  revoked_ms: Ms | null;
  live: boolean;
  network: string;
  browser: string;
}

export interface UserMachine {
  id: string;
  alias: string;
  status: MachineStatus;
  online: boolean;
  engine_version: string;
  behind: boolean;
  enrolled_ms: Ms;
  last_seen_ms: Ms | null;
}

/** A user's relay month: bytes is the own pool's (their own machines),
 * shared_bytes the shared pool's (what is shared with them). */
export interface MonthBytes {
  month: string;
  bytes: number;
  shared_bytes: number;
}

export interface UserDetail {
  now_ms: Ms;
  user: {
    id: string;
    provider: string;
    issuer: string;
    subject: string;
    email: string;
    email_verified: boolean;
    display_name: string;
    status: UserStatus;
    created_ms: Ms;
    tenant_id: string;
    /** The user's plan ("free", ...). */
    plan: string;
  };
  signup: 'allowlist' | 'open';
  allow_entries: { id: string; kind: 'email' | 'subject'; created_ms: Ms; bound_ms: Ms | null }[];
  /** The command that disallows this account, for copying. */
  disallow_command: string;
  sessions: SessionRow[];
  machines: UserMachine[];
  /** This user's effective allowances, own machines and shared with them;
   * -1 = unlimited. */
  relay: { enabled: boolean; allowance_bytes: number; shared_allowance_bytes: number; months: MonthBytes[] };
  /** Every limit key, the operator's overrides marked. */
  limits: Limit[];
  /** The command that sets this user's entitlements, for copying. */
  entitle_command: string;
  workspace: { revision: number; updated_ms: Ms } | null;
  events: AuditEvent[];
}

/** One limit as it applies to a user (feat/cp-entitlements). */
export interface Limit {
  key: string;
  /** What the limit is, in a sentence. */
  doc: string;
  /** Already formatted: "20 GB", "unlimited", "on", "5". */
  value: string;
  /** Set by the operator for this user. */
  overridden: boolean;
  /** Only when overridden. */
  set_ms: Ms | null;
  /** Only when overridden; "" when none. */
  note: string;
}

export type MachineStatus = 'active' | 'revoked';

export interface MachineRow {
  id: string;
  /** Its owner's name for it (the alias). */
  name: string;
  owner_user_id: string;
  owner_email: string;
  status: MachineStatus;
  online: boolean;
  engine_version: string;
  behind: boolean;
  key_version: number;
  enrolled_ms: Ms;
  last_seen_ms: Ms | null;
  revoked_ms: Ms | null;
}

export interface Machines extends Paged<MachineRow> {
  versions: { version: string; count: number }[];
  latest_engine_version: string;
}

export interface MachineDetail {
  now_ms: Ms;
  machine: MachineRow & {
    tenant_id: string;
    policy_epoch: number;
    fingerprint: string;
    enrollment_id: string;
  };
  keys: { version: number; fingerprint: string; state: 'current' | 'replaced'; added_ms: Ms }[];
  enrollment: EnrollmentRow | null;
  inventory: {
    updated_ms: Ms;
    seq: number;
    terminals: Record<string, number>; // state → count
    apps: Record<string, number>;
    unknown: number;
  } | null;
  live: { online: boolean; connections: number; relay_only: number };
  revoke_command: string;
  events: AuditEvent[];
}

export type EnrollmentStatus = 'pending' | 'approved' | 'confirmed' | 'denied';

export interface EnrollmentRow {
  id: string;
  status: EnrollmentStatus;
  expired: boolean;
  /** Pending, and no poll for 3 poll intervals. */
  not_polling: boolean;
  os: string;
  engine_version: string;
  network: string;
  created_ms: Ms;
  expires_ms: Ms;
  approved_ms: Ms | null;
  consumed_ms: Ms | null;
  last_poll_ms: Ms | null;
  approver_user_id: string;
  approver_email: string;
  machine_id: string; // the machine it became, "" until confirmed
  machine_name: string;
  replaces_machine_id: string;
  replaces_machine_name: string;
}

export interface Enrollments extends Paged<EnrollmentRow> {
  retention_s: number;
}

export interface Provider {
  slug: string;
  display_name: string;
  issuer: string;
  kind: 'oidc' | 'github';
  email_trusted: boolean;
}

export interface Signups {
  now_ms: Ms;
  mode: 'allowlist' | 'open';
  providers: Provider[];
  entries: {
    id: string;
    provider: string;
    kind: 'email' | 'subject';
    subject: string; // "" for an email entry not yet bound
    user_id: string; // "" when not bound
    /** The bound user's email, never the entry's own (that is shown on
     * asking, signupEmail). */
    user_email: string;
    user_status: UserStatus | '';
    created_ms: Ms;
    bound_ms: Ms | null;
    remove_command: string;
  }[];
  entries_truncated: boolean;
  refused: {
    recent: { id: number; at_ms: Ms; network: string }[];
    in_24h: number;
    in_7d: number;
    kept_max: number;
  };
  /** Users no entry admits. */
  without_entry: SignupUser[];
  /** The newest 50 users, entry or not. */
  recent_users: SignupUser[];
  /** The newest 500 disabled users. */
  disabled_users: SignupUser[];
}

export interface SignupUser {
  user_id: string;
  user_email: string;
  provider: string;
  status: UserStatus;
  created_ms: Ms;
}

export interface Relay {
  now_ms: Ms;
  enabled: boolean;
  /** The plan's allowances (-1 unlimited), own and shared. */
  allowance_bytes: number;
  shared_allowance_bytes: number;
  budget_bytes: number | null;
  month: string;
  months: string[];
  /** Both pools; month_shared_bytes is the shared pool's part. */
  month_bytes: number;
  month_shared_bytes: number;
  projected_bytes: number | null;
  totals: { month: string; bytes: number; users: number }[];
  /** One row per user and pool. share: bytes over the user's allowance of
   * the pool, 0..n (1 = 100%); 0 when unlimited. allowance_bytes: the
   * user's of the pool, -1 = unlimited. */
  users: {
    user_id: string;
    user_email: string;
    pool: 'own' | 'shared';
    bytes: number;
    share: number;
    allowance_bytes: number;
    overridden: boolean;
  }[];
  users_truncated: boolean;
  meter: Meter & { streams: { boot: string; seq: number; seen_ms: Ms }[] };
  live: { connections: number; relay_only: number };
}

/** An abuse report (feat/cp-entitlements). Its own words are read one at a
 * time through reports/{id}/text, never listed. */
export interface ReportRow {
  id: string;
  created_ms: Ms;
  reason: string;
  /** "" for an anonymous visitor. */
  reporter_user_id: string;
  reporter_email: string;
  /** "" when absent. */
  subject_user_id: string;
  subject_email: string;
  /** "" when absent. */
  subject_grant_id: string;
  text_bytes: number;
}

export interface Reports extends Paged<ReportRow> {
  reasons: string[];
}

export interface Audit {
  now_ms: Ms;
  items: AuditEvent[];
  /** Pass as `before` for the next (older) page; null at the end. */
  next_before: number | null;
  types: string[];
  groups: { id: string; label: string }[];
}

export interface System {
  now_ms: Ms;
  service: Service;
  config: {
    public_origin: string;
    origin_suffix: string;
    origin_port: number;
    signup: 'allowlist' | 'open';
    session_idle_s: number;
    session_absolute_s: number;
    reauth_window_s: number;
    trust_proxy_headers: boolean;
    log_level: string;
    turn_urls: string[];
    turn_ttl_s: number;
    turn_allowance_bytes: number;
    /** What is shared with users (ADR-0015 §8.4); unset, the own one. */
    turn_shared_allowance_bytes: number;
    relay_budget_bytes: number | null;
    providers: Provider[];
  };
  redacted: string[];
  database: {
    schema_version: number;
    size_bytes: number;
    migrations: { version: number; name: string; applied_ms: Ms }[];
    counts: Record<string, number>; // table → rows
  };
  signing_keys: { kid: string; state: 'active' | 'withdrawn'; created_ms: Ms; withdrawn_ms: Ms | null }[];
  live: LiveCounts;
}

export interface ApiError {
  error: 'bad_request' | 'not_found' | 'timeout' | 'internal' | 'forbidden' | 'misdirected' | string;
}
