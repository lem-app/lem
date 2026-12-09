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

// A user (docs/design/admin.md §3.3): the one page with an email and a
// name, for answering a support request. Each read is audited on the
// server. Commands are shown for copying, never run.

import { ArrowLeftIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import type { SessionRow, UserDetail, UserMachine } from '../api/types';
import { AdminBars } from '../components/AdminBars';
import { AdminCommand } from '../components/Command';
import { DataTable, type Column } from '../components/DataTable';
import { EventsTable } from '../components/Events';
import {
  FullTime,
  Id,
  KeyValues,
  Link,
  Online,
  PageTop,
  Section,
  StatusBadge,
  Time,
} from '../components/bits';
import { Empty, ErrorAlert, isNotFound, NotFoundCard, SkeletonRows } from '../components/states';
import { allowance, bytes, count, monthLabel, percent } from '../lib/format';
import { useResource } from '../lib/resource';
import { BASE, machinePath, withQuery } from '../router';

function machineColumns(now: number): Column<UserMachine>[] {
  return [
    { key: 'id', header: 'Machine', cell: (m) => <Id id={m.id} href={machinePath(m.id)} /> },
    { key: 'alias', header: 'Name', cell: (m) => m.alias },
    { key: 'status', header: 'Status', cell: (m) => <StatusBadge status={m.status} /> },
    { key: 'online', header: 'Online', cell: (m) => <Online online={m.online} /> },
    {
      key: 'version',
      header: 'Engine',
      cell: (m) => (
        <span className="inline-flex items-center gap-2 font-mono text-[13px]">
          {m.engine_version === '' ? '–' : m.engine_version}
          {m.behind && <Badge variant="outline">Behind</Badge>}
        </span>
      ),
    },
    { key: 'seen', header: 'Last seen', cell: (m) => <Time ms={m.last_seen_ms} now={now} /> },
  ];
}

function sessionColumns(now: number): Column<SessionRow>[] {
  return [
    {
      key: 'browser',
      header: 'Browser',
      cell: (s) => (
        <span className="inline-flex items-center gap-2">
          {s.browser === '' ? <span className="text-muted-foreground">Unknown</span> : s.browser}
          {s.live ? (
            <Badge variant="success">Live</Badge>
          ) : (
            <Badge variant="muted">{s.revoked_ms !== null ? 'Signed out' : 'Expired'}</Badge>
          )}
        </span>
      ),
    },
    {
      key: 'network',
      header: 'Network',
      cell: (s) => <span className="font-mono text-[13px]">{s.network === '' ? '–' : s.network}</span>,
    },
    { key: 'created', header: 'Signed in', cell: (s) => <Time ms={s.created_ms} now={now} /> },
    { key: 'seen', header: 'Last seen', cell: (s) => <Time ms={s.last_seen_ms} now={now} /> },
    { key: 'sid', header: 'Session', cell: (s) => <Id id={s.sid} /> },
  ];
}

/** Every limit as it applies to this user; the operator's overrides marked. */
function LimitsSection({ d }: { d: UserDetail }) {
  const overridden = d.limits.filter((l) => l.overridden).length;
  return (
    <Section
      title="Limits"
      description={
        overridden === 0
          ? `The ${d.user.plan} plan's limits.`
          : `The ${d.user.plan} plan's limits, ${count(overridden)} set by the operator.`
      }
    >
      {d.limits.length === 0 ? (
        <p className="text-sm text-muted-foreground">No limits apply.</p>
      ) : (
        <dl className="divide-y divide-border text-sm">
          {d.limits.map((l) => (
            <div key={l.key} className="grid grid-cols-1 gap-x-6 gap-y-1 py-2.5 sm:grid-cols-[1fr_auto]">
              <dt className="flex flex-col gap-0.5">
                <span>{l.doc}</span>
                <span className="font-mono text-xs text-muted-foreground">{l.key}</span>
              </dt>
              <dd className="flex flex-col gap-1 sm:items-end">
                <span className="font-mono tabular-nums">{l.value}</span>
                {l.overridden && (
                  <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground sm:justify-end">
                    <Badge variant="warning">Set by the operator</Badge>
                    {l.set_ms !== null && <Time ms={l.set_ms} now={d.now_ms} />}
                    {l.note !== '' && <span className="text-secondary-foreground">· {l.note}</span>}
                  </span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <div className="mt-4 flex flex-col gap-1.5">
        <p className="text-[13px] font-medium text-secondary-foreground">
          To change this user&apos;s limits or plan, on the host:
        </p>
        <AdminCommand command={d.entitle_command} />
      </div>
    </Section>
  );
}

/** One relay pool's latest month against its allowance (-1 unlimited). */
function RelayPoolLine({ name, used, limit }: { name: string; used: number; limit: number }) {
  if (limit < 0)
    return (
      <p className="flex justify-between text-sm">
        <span>{name}</span>
        <span className="font-mono tabular-nums">{bytes(used)} of unlimited</span>
      </p>
    );
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <div className="flex justify-between">
        <span>{name}</span>
        <span className="font-mono tabular-nums">
          {bytes(used)} of {bytes(limit)} · {percent(limit > 0 ? used / limit : 1)}
        </span>
      </div>
      <Progress
        aria-label={`Relay used: ${name.toLowerCase()}`}
        value={used}
        max={limit}
        tone={used >= limit ? 'warning' : 'default'}
      />
    </div>
  );
}

/** The user's relay: two pools, their own machines and what is shared with
 * them, each with its allowance (ADR-0015 §8.4). */
function RelaySection({ d }: { d: UserDetail }) {
  const r = d.relay;
  const latest = r.months[r.months.length - 1];
  return (
    <Section
      title="Relay"
      description={
        !r.enabled
          ? 'No relay allowance configured'
          : `Allowances a month: ${allowance(r.allowance_bytes)} own machines, ${allowance(r.shared_allowance_bytes)} shared with them`
      }
    >
      {latest !== undefined && r.enabled && (
        <div className="mb-4 flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">{monthLabel(latest.month)}</p>
          <RelayPoolLine name="Own machines" used={latest.bytes} limit={r.allowance_bytes} />
          <RelayPoolLine
            name="Shared with them"
            used={latest.shared_bytes}
            limit={r.shared_allowance_bytes}
          />
        </div>
      )}
      {r.months.length === 0 ? (
        <p className="text-sm text-muted-foreground">No relayed bytes recorded.</p>
      ) : (
        <AdminBars
          title="Relayed bytes per month, both pools"
          bars={r.months.map((m) => ({ label: monthLabel(m.month, true), value: m.bytes + m.shared_bytes }))}
          format={bytes}
          tooltip={(b) => `${b.label} · ${bytes(b.value)}`}
        />
      )}
    </Section>
  );
}

function AllowEntries({ d }: { d: UserDetail }) {
  if (d.allow_entries.length === 0)
    return <span className="text-muted-foreground">No entry admits this account</span>;
  return (
    <span className="flex flex-col gap-1">
      {d.allow_entries.map((e) => (
        <span key={e.id} className="inline-flex flex-wrap items-center gap-x-2">
          <Id id={e.id} />
          <span className="text-muted-foreground">
            {e.kind === 'email' ? 'email entry' : 'account entry'}
            {e.bound_ms !== null && (
              <>
                , bound <Time ms={e.bound_ms} now={d.now_ms} />
              </>
            )}
          </span>
        </span>
      ))}
    </span>
  );
}

export function UserPage({ id }: { id: string }) {
  const res = useResource(`user:${id}`, (api, s) => api.user(id, s));
  const back = (
    <Link
      href={`${BASE}/users`}
      className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground"
    >
      <ArrowLeftIcon className="size-3.5" aria-hidden="true" /> Users
    </Link>
  );
  if (isNotFound(res.error))
    return (
      <NotFoundCard
        title="User not found"
        what={{ kind: 'user', id }}
        back={`${BASE}/users`}
        backLabel="Back to users"
      />
    );
  const d = res.data;
  return (
    <>
      <PageTop
        back={back}
        title={<Id id={id} full />}
        actions={d !== null ? <StatusBadge status={d.user.status} /> : undefined}
        loadedAt={res.loadedAt}
        loading={res.loading}
        onRefresh={res.refresh}
      />
      {res.error !== null && <ErrorAlert error={res.error} what="this user" onRetry={res.refresh} />}
      {d === null ? (
        res.error === null && <SkeletonRows rows={8} />
      ) : (
        <>
          <Section title="Account">
            <KeyValues
              rows={[
                [
                  'Email',
                  d.user.email === '' ? (
                    <span className="text-muted-foreground">none</span>
                  ) : (
                    <>
                      {d.user.email}{' '}
                      <span className="text-muted-foreground">
                        ({d.user.email_verified ? `verified by ${d.user.provider}` : 'not verified'})
                      </span>
                    </>
                  ),
                ],
                [
                  'Name',
                  d.user.display_name === '' ? (
                    <span className="text-muted-foreground">none</span>
                  ) : (
                    d.user.display_name
                  ),
                ],
                [
                  'Provider',
                  <span className="inline-flex flex-wrap items-center gap-x-2">
                    {d.user.provider}{' '}
                    <span className="font-mono text-[13px] text-muted-foreground">{d.user.issuer}</span>
                    <span className="text-muted-foreground">subject</span> <Id id={d.user.subject} />
                  </span>,
                ],
                ['Created', <FullTime ms={d.user.created_ms} now={d.now_ms} />],
                ['Tenant', <Id id={d.user.tenant_id} full />],
                ['Plan', <Badge variant="outline">{d.user.plan}</Badge>],
                // With sign-up open, an entry is shown only if one exists.
                ...(d.signup === 'open' && d.allow_entries.length === 0
                  ? []
                  : [['Allowlist', <AllowEntries d={d} />] satisfies [string, ReactNode]]),
                [
                  'Workspace',
                  d.workspace === null ? (
                    <span className="text-muted-foreground">never saved</span>
                  ) : (
                    <span>
                      saved <Time ms={d.workspace.updated_ms} now={d.now_ms} /> (revision{' '}
                      {d.workspace.revision})
                    </span>
                  ),
                ],
              ]}
            />
            <div className="mt-5 flex flex-col gap-1.5">
              <p className="text-[13px] font-medium text-secondary-foreground">
                {d.signup === 'open'
                  ? 'To disable this account, on the host:'
                  : 'To disallow this account, on the host:'}
              </p>
              <AdminCommand command={d.disallow_command} />
            </div>
          </Section>
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
            <Section title={`Machines (${d.machines.length})`} flush>
              <DataTable
                caption="Machines"
                columns={machineColumns(d.now_ms)}
                rows={d.machines}
                rowKey={(m) => m.id}
                empty={<Empty>No machines. This user has not added one.</Empty>}
              />
            </Section>
            <Section
              title="Sign-in sessions"
              description={`${d.sessions.filter((s) => s.live).length} live of the newest ${d.sessions.length}`}
              flush
            >
              <DataTable
                caption="Sign-in sessions"
                columns={sessionColumns(d.now_ms)}
                rows={d.sessions}
                rowKey={(s) => s.sid}
                empty={<Empty>No sign-in sessions.</Empty>}
              />
            </Section>
          </div>
          <LimitsSection d={d} />
          <RelaySection d={d} />
          <Section
            title={`Recent events (${d.events.length})`}
            actions={
              <Link href={withQuery(`${BASE}/audit`, { user: id })} className="text-sm font-medium">
                View in audit log →
              </Link>
            }
            flush
          >
            <EventsTable events={d.events} empty={<Empty>No events for this user.</Empty>} />
          </Section>
        </>
      )}
    </>
  );
}
