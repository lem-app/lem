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

// Relay (docs/design/admin.md §3.8): the meter, the month to date, its
// projection and the budget, twelve months of totals, and users by bytes.
// Bytes, never money: the budget is the figure that matters (ADR-0006 §3.6).

import { Alert, Badge, Card, Label, Select } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import type { Relay } from '../api/types';
import { AdminBars } from '../components/AdminBars';
import { DataTable, type Column } from '../components/DataTable';
import { KeyValues, PageTop, Section, Time, UserRef } from '../components/bits';
import { Empty, ErrorAlert, SkeletonRows } from '../components/states';
import { allowance, bytes, count, monthLabel, percent, plural } from '../lib/format';
import { useResource } from '../lib/resource';
import { useQuery } from '../router';

const METER: Record<
  Relay['meter']['state'],
  { label: string; variant: 'success' | 'destructive' | 'warning' | 'muted' }
> = {
  ok: { label: 'Reporting', variant: 'success' },
  fail_closed: { label: 'Failing closed', variant: 'destructive' },
  alert: { label: 'Alert', variant: 'warning' },
  off: { label: 'Off', variant: 'muted' },
};

/** Over at 100%, near at 80% of the allowance. */
export function shareBadge(share: number): 'over' | 'near' | null {
  if (share >= 1) return 'over';
  if (share >= 0.8) return 'near';
  return null;
}

/** A relay pool's name (ADR-0015 §8.4). */
export const POOL: Record<Relay['users'][number]['pool'], string> = {
  own: 'Own machines',
  shared: 'Shared with them',
};

function userColumns(): Column<Relay['users'][number]>[] {
  return [
    { key: 'user', header: 'User', cell: (u) => <UserRef id={u.user_id} email={u.user_email} /> },
    { key: 'pool', header: 'Pool', cell: (u) => POOL[u.pool] },
    { key: 'bytes', header: 'Relayed', align: 'right', cell: (u) => bytes(u.bytes) },
    {
      key: 'allowance',
      header: 'Allowance',
      align: 'right',
      cell: (u) => (
        <span className="inline-flex items-center gap-1.5">
          {u.overridden && (
            <Badge variant="muted" title="Set by the operator for this user">
              custom
            </Badge>
          )}
          {allowance(u.allowance_bytes)}
        </span>
      ),
    },
    {
      key: 'share',
      header: 'Of their allowance',
      cell: (u) => {
        if (u.allowance_bytes < 0) return <span className="text-muted-foreground">–</span>;
        const b = shareBadge(u.share);
        return (
          <span className="flex items-center gap-3">
            <Progress
              aria-label="Share of their allowance"
              className="w-28"
              value={Math.min(u.share, 1) * 100}
              tone={b === 'over' ? 'warning' : 'default'}
            />
            <span className="w-12 font-mono text-[13px] tabular-nums">{percent(u.share)}</span>
            {b === 'over' && <Badge variant="warning">Over</Badge>}
            {b === 'near' && <Badge variant="outline">Near</Badge>}
          </span>
        );
      },
    },
  ];
}

export function RelayPage() {
  const [q, setQ] = useQuery();
  const month = q.get('month');
  const res = useResource(`relay:${month ?? ''}`, (api, s) => api.relay(month, s));
  const d = res.data;
  return (
    <>
      <PageTop
        title="Relay"
        description={
          d !== null && d.enabled
            ? `Allowances per user a month, unless set for a user: ${allowance(d.allowance_bytes)} for their own machines, ${allowance(d.shared_allowance_bytes)} for what is shared with them`
            : undefined
        }
        loadedAt={res.loadedAt}
        loading={res.loading}
        onRefresh={res.refresh}
        actions={
          d !== null && d.months.length > 0 ? (
            <div className="flex items-center gap-2">
              <Label htmlFor="month">Month</Label>
              <Select
                id="month"
                className="h-8 w-40 md:text-[13px]"
                value={d.month}
                onChange={(e) => setQ({ month: e.target.value })}
              >
                {d.months.map((m) => (
                  <option key={m} value={m}>
                    {monthLabel(m)}
                  </option>
                ))}
              </Select>
            </div>
          ) : undefined
        }
      />
      {res.error !== null && <ErrorAlert error={res.error} what="relay usage" onRetry={res.refresh} />}
      {d === null ? (
        res.error === null && <SkeletonRows rows={8} />
      ) : !d.enabled ? (
        <Alert>
          No relay allowance is configured, so the control plane counts no relayed bytes. Set{' '}
          <code className="font-mono">LEM_TURN_ALLOWANCE</code> to meter the relay.
        </Alert>
      ) : (
        <>
          {d.meter.state === 'fail_closed' && (
            <Alert variant="destructive">Relay is refused to everyone now: {d.meter.reason}.</Alert>
          )}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <Section title={monthLabel(d.month)}>
              <div className="flex flex-col gap-3">
                <p className="text-3xl font-semibold tracking-tight tabular-nums">{bytes(d.month_bytes)}</p>
                <p className="text-sm text-muted-foreground" data-testid="relay-month-pools">
                  {bytes(d.month_bytes - d.month_shared_bytes)} own machines, {bytes(d.month_shared_bytes)}{' '}
                  shared with them
                </p>
                <p className="text-sm text-muted-foreground">
                  {d.projected_bytes !== null ? (
                    <>
                      projected {bytes(d.projected_bytes)} by the end of the month
                      {d.budget_bytes !== null && ` of the ${bytes(d.budget_bytes)} budget`}
                    </>
                  ) : (
                    'No projection on a month’s first day or for a past month.'
                  )}
                </p>
                {d.budget_bytes !== null && (
                  <Progress
                    aria-label="Month to date against the budget"
                    value={d.month_bytes}
                    max={d.budget_bytes}
                    tone={
                      d.projected_bytes !== null && d.projected_bytes > d.budget_bytes ? 'warning' : 'default'
                    }
                  />
                )}
                {d.budget_bytes === null && (
                  <p className="text-xs text-muted-foreground">
                    No budget configured (<code className="font-mono">admin.relay_budget</code>, the TURN
                    host&apos;s byte stop).
                  </p>
                )}
              </div>
            </Section>
            <Section
              title="Meter"
              actions={<Badge variant={METER[d.meter.state].variant}>{METER[d.meter.state].label}</Badge>}
            >
              <KeyValues
                rows={[
                  ['Last report', <Time ms={d.meter.last_report_ms} now={d.now_ms} none="none yet" />],
                  ...(d.meter.reason !== '' ? ([['Why', d.meter.reason]] as [string, string][]) : []),
                  [
                    'Live now',
                    `${plural(d.live.connections, 'connection')}, ${count(d.live.relay_only)} asked for relay only`,
                  ],
                ]}
              />
              <p className="mt-3 text-xs text-muted-foreground">
                The control plane cannot tell whether an automatic connection fell back to the relay.
              </p>
              {d.meter.streams.length > 0 && (
                <div className="mt-4 overflow-hidden rounded-lg border border-border">
                  <DataTable
                    caption="Report streams"
                    columns={[
                      {
                        key: 'boot',
                        header: 'coturn process',
                        cell: (s) => <span className="font-mono text-[13px]">{s.boot}</span>,
                      },
                      { key: 'seq', header: 'Last report', align: 'right', cell: (s) => count(s.seq) },
                      { key: 'seen', header: 'Seen', cell: (s) => <Time ms={s.seen_ms} now={d.now_ms} /> },
                    ]}
                    rows={d.meter.streams}
                    rowKey={(s) => s.boot}
                    empty={null}
                  />
                </div>
              )}
            </Section>
          </div>
          <Section title="Relayed bytes per month" description="All users, the last 12 months">
            {d.totals.length === 0 ? (
              <p className="text-sm text-muted-foreground">No relayed bytes recorded yet.</p>
            ) : (
              <AdminBars
                title="Relayed bytes per month, all users"
                bars={d.totals.map((t) => ({ label: monthLabel(t.month, true), value: t.bytes }))}
                format={bytes}
              />
            )}
          </Section>
          <Card>
            <div className="flex flex-col gap-1 p-5 pb-3">
              <h2 className="text-base font-semibold tracking-tight">
                Users by bytes, {monthLabel(d.month)}
              </h2>
              <p className="text-sm text-muted-foreground">
                {d.users_truncated
                  ? 'The top 100, a row per user and pool.'
                  : plural(new Set(d.users.map((u) => u.user_id)).size, 'user')}
              </p>
            </div>
            <DataTable
              caption="Users by relayed bytes"
              columns={userColumns()}
              rows={d.users}
              rowKey={(u) => `${u.user_id}:${u.pool}`}
              empty={<Empty>Nobody relayed in {monthLabel(d.month)}.</Empty>}
            />
          </Card>
        </>
      )}
    </>
  );
}
