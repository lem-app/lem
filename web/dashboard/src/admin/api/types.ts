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

// Kept field for field with internal/cp/adminweb. Times are Unix ms UTC; null means unknown or
// never.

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
  title: string;
  count: number;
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
  day: string;
  new_users: number;
  sign_ins: number;
  machines_enrolled: number;
}

export interface Service {
  public_origin: string;
  version: string;
  commit: string;
  latest_engine_version: string;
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
    // -1 means unlimited.
    allowance_bytes: number;
    shared_allowance_bytes: number;
    budget_bytes: number | null;
    month: string;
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
  events_truncated: boolean;
}

export type UserStatus = 'active' | 'disabled';

export interface UserRow {
  id: string;
  email: string;
  provider: string;
  status: UserStatus;
  created_ms: Ms;
  last_seen_ms: Ms | null;
  machines: number;
  sessions_live: number;
  relay_month_bytes: number;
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
  machine_name: string;
  enrollment_id: string;
  session_sid: string;
  kid: string;
  entry_id: string;
  client: string;
  reason: string;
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
    plan: string;
  };
  signup: 'allowlist' | 'open';
  allow_entries: { id: string; kind: 'email' | 'subject'; created_ms: Ms; bound_ms: Ms | null }[];
  disallow_command: string;
  sessions: SessionRow[];
  machines: UserMachine[];
  // -1 means unlimited.
  relay: { enabled: boolean; allowance_bytes: number; shared_allowance_bytes: number; months: MonthBytes[] };
  limits: Limit[];
  entitle_command: string;
  workspace: { revision: number; updated_ms: Ms } | null;
  events: AuditEvent[];
}

export interface Limit {
  key: string;
  doc: string;
  value: string;
  overridden: boolean;
  set_ms: Ms | null;
  note: string;
}

export type MachineStatus = 'active' | 'revoked';

export interface MachineRow {
  id: string;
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
    terminals: Record<string, number>;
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
  machine_id: string;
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
    subject: string;
    user_id: string;
    // The bound user's email, never the entry's own address.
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
  without_entry: SignupUser[];
  recent_users: SignupUser[];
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
  // -1 means unlimited.
  allowance_bytes: number;
  shared_allowance_bytes: number;
  budget_bytes: number | null;
  month: string;
  months: string[];
  month_bytes: number;
  month_shared_bytes: number;
  projected_bytes: number | null;
  totals: { month: string; bytes: number; users: number }[];
  // share: bytes over the allowance, 1 = 100%, 0 when unlimited. allowance_bytes: -1 = unlimited.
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

// Its own words are read one at a time through reports/{id}/text, never listed.
export interface ReportRow {
  id: string;
  created_ms: Ms;
  reason: string;
  reporter_user_id: string;
  reporter_email: string;
  subject_user_id: string;
  subject_email: string;
  subject_grant_id: string;
  text_bytes: number;
}

export interface Reports extends Paged<ReportRow> {
  reasons: string[];
}

export interface Audit {
  now_ms: Ms;
  items: AuditEvent[];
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
    turn_shared_allowance_bytes: number;
    relay_budget_bytes: number | null;
    providers: Provider[];
  };
  redacted: string[];
  database: {
    schema_version: number;
    size_bytes: number;
    migrations: { version: number; name: string; applied_ms: Ms }[];
    counts: Record<string, number>;
  };
  signing_keys: { kid: string; state: 'active' | 'withdrawn'; created_ms: Ms; withdrawn_ms: Ms | null }[];
  live: LiveCounts;
}

export interface ApiError {
  error: 'bad_request' | 'not_found' | 'timeout' | 'internal' | 'forbidden' | 'misdirected' | string;
}
