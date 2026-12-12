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

// Overview (docs/design/admin.md §3.1): what needs attention first, then
// four tiles and two charts. The window applies to counted events, never to
// the totals.

import type { ReactNode } from 'react';
import { Progress } from '@/components/ui/progress';
import { Card, Label, Select } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import type { Overview as OverviewData } from '../api/types';
import { AdminBars } from '../components/AdminBars';
import { AttentionList } from '../components/Attention';
import { Link, Num, PageTop, Section } from '../components/bits';
import { ErrorAlert, SkeletonTiles } from '../components/states';
import { bytes, count, dayLabel, monthLabel, plural, relative } from '../lib/format';
import { useResource } from '../lib/resource';
import { BASE, useQuery } from '../router';

const WINDOWS = [
  { id: '24h', label: '24 hours', short: '24 h' },
  { id: '7d', label: '7 days', short: '7 d' },
  { id: '30d', label: '30 days', short: '30 d' },
] as const;

export function windowOf(q: URLSearchParams): '24h' | '7d' | '30d' {
  const w = q.get('window');
  return w === '7d' || w === '30d' ? w : '24h';
}

function Tile({
  title,
  href,
  big,
  lines,
}: {
  title: string;
  href: string;
  big: ReactNode;
  lines: ReactNode[];
}) {
  return (
    <Card className="flex flex-col gap-2 p-5">
      <Link href={href} className="text-sm font-medium text-secondary-foreground">
        {title}
      </Link>
      <div className="text-3xl font-semibold tracking-tight tabular-nums">{big}</div>
      <div className="flex flex-col gap-0.5 text-sm text-muted-foreground">
        {lines.map((l, i) => (
          <div key={i}>{l}</div>
        ))}
      </div>
    </Card>
  );
}

const METER_TEXT: Record<OverviewData['relay']['meter']['state'], string> = {
  ok: 'meter reporting',
  fail_closed: 'relay refused to everyone',
  alert: 'meter alert',
  off: 'no meter',
};

function RelayTile({ d }: { d: OverviewData }) {
  const r = d.relay;
  if (!r.enabled)
    return <Tile title="Relay" href={`${BASE}/relay`} big="–" lines={['No relay allowance configured']} />;
  const lines: ReactNode[] = [];
  if (r.projected_bytes !== null)
    lines.push(
      <>
        projected <Num>{bytes(r.projected_bytes)}</Num>
        {r.budget_bytes !== null && (
          <>
            {' '}
            of a <Num>{bytes(r.budget_bytes)}</Num> budget
          </>
        )}
      </>,
    );
  if (r.budget_bytes !== null)
    lines.push(
      <Progress
        className="my-1"
        aria-label="Month to date against the budget"
        value={r.month_bytes}
        max={r.budget_bytes}
        tone={r.projected_bytes !== null && r.projected_bytes > r.budget_bytes ? 'warning' : 'default'}
      />,
    );
  lines.push(
    <span className={cn(r.meter.state === 'fail_closed' && 'font-medium text-red-700')}>
      {METER_TEXT[r.meter.state]}
      {r.meter.last_report_ms !== null && ` · ${relative(r.meter.last_report_ms, d.now_ms)}`}
    </span>,
  );
  return (
    <Tile
      title={`Relay, ${monthLabel(r.month).split(' ')[0]}`}
      href={`${BASE}/relay`}
      big={bytes(r.month_bytes)}
      lines={lines}
    />
  );
}

export function OverviewPage() {
  const [q, setQ] = useQuery();
  const win = windowOf(q);
  const short = WINDOWS.find((w) => w.id === win)?.short ?? win;
  const res = useResource(`overview:${win}`, (api, s) => api.overview(win, s));
  const d = res.data;
  return (
    <>
      <PageTop
        title="Overview"
        loadedAt={res.loadedAt}
        loading={res.loading}
        onRefresh={res.refresh}
        actions={
          <div className="flex items-center gap-2">
            <Label htmlFor="window">Window</Label>
            <Select
              id="window"
              className="h-8 w-32 md:text-[13px]"
              value={win}
              onChange={(e) => setQ({ window: e.target.value === '24h' ? null : e.target.value })}
            >
              {WINDOWS.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.label}
                </option>
              ))}
            </Select>
          </div>
        }
      />
      {res.error !== null && <ErrorAlert error={res.error} what="the overview" onRetry={res.refresh} />}
      {d === null ? (
        res.error === null && <SkeletonTiles />
      ) : (
        <div className={cn('flex flex-col gap-6 transition-opacity', res.loading && 'opacity-60')}>
          <section className="flex flex-col gap-3" aria-labelledby="attention">
            <h2 id="attention" className="text-base font-semibold tracking-tight">
              Needs attention
            </h2>
            <AttentionList items={d.attention} />
            {d.events_truncated && (
              <p className="text-xs text-muted-foreground">Counted over the newest 100,000 events.</p>
            )}
          </section>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Tile
              title="Users"
              href={`${BASE}/users`}
              big={count(d.users.total)}
              lines={[
                `${count(d.users.new_in_window)} new · ${short}`,
                `${count(d.users.signed_in_in_window)} signed in · ${short}`,
                `${count(d.users.disabled)} disabled`,
                <Link href={`${BASE}/reports`} className="text-muted-foreground">
                  {plural(d.reports.in_window, 'abuse report')} · {short}
                </Link>,
              ]}
            />
            <Tile
              title="Machines"
              href={`${BASE}/machines`}
              big={
                <>
                  {count(d.machines.online)}
                  <span className="text-lg font-normal text-muted-foreground">
                    {' '}
                    online / {count(d.machines.active)}
                  </span>
                </>
              }
              lines={[
                `${count(d.machines.enrolled_in_window)} added · ${short}`,
                `${count(d.machines.behind)} behind the latest engine`,
                `${count(d.enrollments.pending)} enrollments pending`,
              ]}
            />
            <Tile
              title="Live now"
              href={`${BASE}/system`}
              big={plural(d.live.connections, 'connection')}
              lines={[
                `${count(d.live.relay_only)} relay-only`,
                `${plural(d.live.browsers, 'browser')} · ${plural(d.live.engines, 'engine')}`,
              ]}
            />
            <RelayTile d={d} />
          </div>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Section title="New users per day" description="Last 30 days, UTC">
              <AdminBars
                title="New users per day, last 30 days"
                bars={d.daily.map((x) => ({ label: dayLabel(x.day), value: x.new_users }))}
                format={(v) => plural(v, 'new user')}
              />
            </Section>
            <Section title="Sign-ins per day" description="Last 30 days, UTC">
              <AdminBars
                title="Sign-ins per day, last 30 days"
                bars={d.daily.map((x) => ({ label: dayLabel(x.day), value: x.sign_ins }))}
                format={(v) => plural(v, 'sign-in')}
              />
            </Section>
          </div>
        </div>
      )}
    </>
  );
}
