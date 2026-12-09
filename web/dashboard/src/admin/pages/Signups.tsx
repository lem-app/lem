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

// Sign-ups (docs/design/admin.md §3.7): the mode and the providers, then by
// mode. Open: the newest users and the disabled ones, then refusals and
// allowlist entries left from an allowlist, if any. Allowlist: the entries
// (an email entry's address hidden until Show email, one audited read per
// entry), refused sign-ups, and users no entry admits. A bound entry's user
// shows with their email; the entry's own address (perhaps never a user's)
// only on Show email.

import { EyeIcon } from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/card';
import type { SignupUser, Signups } from '../api/types';
import { AdminCommandInline } from '../components/Command';
import { DataTable, type Column } from '../components/DataTable';
import {
  CopyButton,
  Id,
  KeyValues,
  Num,
  PageTop,
  Section,
  StatusBadge,
  Time,
  UserRef,
} from '../components/bits';
import { Empty, ErrorAlert, SkeletonRows } from '../components/states';
import { describeError } from '../api/client';
import { count, plural } from '../lib/format';
import { useApi, useResource } from '../lib/resource';

type Entry = Signups['entries'][number];

/** Show email: one entry's address, read when asked. */
function RevealEmail({ id }: { id: string }) {
  const api = useApi();
  const [state, setState] = useState<{ email: string } | { error: string } | 'loading' | null>(null);
  if (state === null || state === 'loading')
    return (
      <Button
        size="xs"
        variant="outline"
        disabled={state === 'loading'}
        onClick={() => {
          setState('loading');
          api.signupEmail(id).then(
            (r) => setState({ email: r.email }),
            (e: unknown) => setState({ error: describeError(e, 'the email') }),
          );
        }}
      >
        <EyeIcon />
        Show email
      </Button>
    );
  if ('error' in state) return <span className="text-xs text-red-700">{state.error}</span>;
  return (
    <span className="inline-flex items-center gap-1">
      {state.email}
      <CopyButton text={state.email} label="Copy email" />
    </span>
  );
}

/** With sign-up open an entry never used is nobody waiting: no warning. */
function entryColumns(now: number, open: boolean): Column<Entry>[] {
  return [
    { key: 'id', header: 'Entry', cell: (e) => <Id id={e.id} /> },
    { key: 'provider', header: 'Provider', cell: (e) => e.provider },
    {
      key: 'kind',
      header: 'Admits',
      cell: (e) =>
        e.kind === 'email' ? (
          <span className="inline-flex items-center gap-2">
            <Badge variant="outline">Email</Badge>
            <RevealEmail id={e.id} />
          </span>
        ) : (
          <span className="inline-flex items-center gap-2">
            <Badge variant="outline">Account</Badge>
            <Id id={e.subject} />
          </span>
        ),
    },
    {
      key: 'user',
      header: 'Signed up as',
      cell: (e) =>
        e.user_id === '' ? (
          <Badge variant={open ? 'outline' : 'warning'}>Not signed in yet</Badge>
        ) : (
          <span className="inline-flex items-center gap-2">
            <UserRef id={e.user_id} email={e.user_email} />
            {e.user_status !== '' && <StatusBadge status={e.user_status} />}
          </span>
        ),
    },
    { key: 'created', header: 'Added', cell: (e) => <Time ms={e.created_ms} now={now} /> },
    {
      key: 'remove',
      header: 'To remove',
      cell: (e) => <AdminCommandInline command={e.remove_command} />,
    },
  ];
}

function userColumns(now: number): Column<SignupUser>[] {
  return [
    { key: 'id', header: 'User', cell: (u) => <UserRef id={u.user_id} email={u.user_email} /> },
    { key: 'provider', header: 'Provider', cell: (u) => u.provider },
    { key: 'status', header: 'Status', cell: (u) => <StatusBadge status={u.status} /> },
    { key: 'created', header: 'Created', cell: (u) => <Time ms={u.created_ms} now={now} /> },
  ];
}

function Users({
  caption,
  title,
  description,
  rows,
  now,
  empty,
}: {
  caption: string;
  title: string;
  description?: string;
  rows: SignupUser[];
  now: number;
  empty: string;
}) {
  return (
    <Section title={title} description={description} flush>
      <DataTable
        caption={caption}
        columns={userColumns(now)}
        rows={rows}
        rowKey={(u) => u.user_id}
        empty={<Empty>{empty}</Empty>}
      />
    </Section>
  );
}

function Refused({ d, description }: { d: Signups; description: ReactNode }) {
  return (
    <Section title="Refused sign-ups" description={description} flush>
      <DataTable
        caption="Refused sign-ups"
        columns={[
          { key: 'id', header: '#', align: 'right', cell: (r) => r.id },
          { key: 'at', header: 'When', cell: (r) => <Time ms={r.at_ms} now={d.now_ms} /> },
          {
            key: 'net',
            header: 'Network',
            cell: (r) => <span className="font-mono text-[13px]">{r.network || '–'}</span>,
          },
        ]}
        rows={d.refused.recent}
        rowKey={(r) => String(r.id)}
        empty={<Empty>No refused sign-ups.</Empty>}
      />
    </Section>
  );
}

function Entries({ d, title, description }: { d: Signups; title: string; description: string }) {
  return (
    <Section
      title={`${title} (${count(d.entries.length)}${d.entries_truncated ? '+' : ''})`}
      description={description}
      flush
    >
      <DataTable
        caption="Allowlist entries"
        columns={entryColumns(d.now_ms, d.mode === 'open')}
        rows={d.entries}
        rowKey={(e) => e.id}
        empty={
          <Empty>
            No entries. <code className="font-mono">lem-control admin allow</code> adds one.
          </Empty>
        }
      />
    </Section>
  );
}

/** Sign-up open: who signed up and who is disabled first; refusals and
 * allowlist entries, left from an allowlist, only when there are any. */
function OpenSignups({ d }: { d: Signups }) {
  return (
    <>
      <Users
        caption="Recent sign-ups"
        title="Recent sign-ups"
        rows={d.recent_users}
        now={d.now_ms}
        empty="No users yet."
      />
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <Users
          caption="Disabled users"
          title={`Disabled users (${count(d.disabled_users.length)})`}
          rows={d.disabled_users}
          now={d.now_ms}
          empty="No disabled users."
        />
        {d.refused.recent.length > 0 && <Refused d={d} description="Refused while sign-up was allowlist." />}
      </div>
      {d.entries.length > 0 && (
        <Entries d={d} title="Allowlist entries" description="They limit nothing while sign-up is open." />
      )}
    </>
  );
}

function AllowlistSignups({ d }: { d: Signups }) {
  return (
    <>
      <Entries
        d={d}
        title="Allowlist"
        description="An email entry's address stays hidden until you show it; each is recorded in the audit log."
      />
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <Refused
          d={d}
          description={
            <>
              <Num>{count(d.refused.in_24h)}</Num> in 24 hours, <Num>{count(d.refused.in_7d)}</Num> in 7 days.
              The provider and subject of each refusal are in lem-control&apos;s log (
              <code className="font-mono">docker compose logs control</code>), never in the database. The
              newest {count(d.refused.kept_max)} are kept.
            </>
          }
        />
        <Users
          caption="Users no entry admits"
          title={`Users no entry admits (${plural(d.without_entry.length, 'user')})`}
          description="Signed up while sign-up was open, or disallowed."
          rows={d.without_entry}
          now={d.now_ms}
          empty="Every user is admitted by an entry."
        />
      </div>
    </>
  );
}

export function SignupsPage() {
  const res = useResource('signups', (api, s) => api.signups(s));
  const d = res.data;
  return (
    <>
      <PageTop
        title="Sign-ups"
        description={
          d === null
            ? undefined
            : d.mode === 'allowlist'
              ? 'Sign-up is allowlist: only allowed accounts can sign up.'
              : 'Sign-up is open: anyone a configured provider signs in becomes a user.'
        }
        loadedAt={res.loadedAt}
        loading={res.loading}
        onRefresh={res.refresh}
      />
      {res.error !== null && <ErrorAlert error={res.error} what="sign-ups" onRetry={res.refresh} />}
      {d === null ? (
        res.error === null && <SkeletonRows rows={8} />
      ) : (
        <>
          <Section title="Providers">
            <KeyValues
              rows={d.providers.map((p) => [
                p.display_name,
                <span className="inline-flex flex-wrap items-center gap-x-2 font-mono text-[13px]">
                  {p.slug} · {p.kind} · {p.issuer}
                  {p.email_trusted && (
                    <Badge variant="outline" className="font-sans">
                      Email trusted
                    </Badge>
                  )}
                </span>,
              ])}
            />
          </Section>
          {d.mode === 'open' ? <OpenSignups d={d} /> : <AllowlistSignups d={d} />}
        </>
      )}
    </>
  );
}
