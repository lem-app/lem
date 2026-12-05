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

// A machine (docs/design/admin.md §3.5). Resources are counts only: never a
// name, a port or anything else from the inventory.

import { ArrowLeftIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/card';
import type { MachineDetail } from '../api/types';
import { AdminCommand } from '../components/Command';
import { DataTable } from '../components/DataTable';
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
import { count, plural } from '../lib/format';
import { useResource } from '../lib/resource';
import { BASE, userPath, withQuery } from '../router';

/** "3 terminals: 2 running, 1 exited". */
export function resourceLine(kind: 'terminal' | 'app', byState: Record<string, number>): string {
  const entries = Object.entries(byState).filter(([, n]) => n > 0);
  const total = entries.reduce((a, [, n]) => a + n, 0);
  const head = plural(total, kind);
  if (total === 0) return head;
  return `${head}: ${entries
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([s, n]) => `${count(n)} ${s}`)
    .join(', ')}`;
}

function Resources({ d }: { d: MachineDetail }) {
  const inv = d.inventory;
  if (inv === null)
    return <p className="text-sm text-muted-foreground">The engine has not reported its resources yet.</p>;
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p>{resourceLine('terminal', inv.terminals)}</p>
      <p>{resourceLine('app', inv.apps)}</p>
      {inv.unknown > 0 && (
        <p className="text-muted-foreground">{plural(inv.unknown, 'resource')} no longer reported</p>
      )}
      <p className="text-muted-foreground">
        Updated <Time ms={inv.updated_ms} now={d.now_ms} /> · snapshot {inv.seq}
      </p>
    </div>
  );
}

export function MachinePage({ id }: { id: string }) {
  const res = useResource(`machine:${id}`, (api, s) => api.machine(id, s));
  const back = (
    <Link
      href={`${BASE}/machines`}
      className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground"
    >
      <ArrowLeftIcon className="size-3.5" aria-hidden="true" /> Machines
    </Link>
  );
  if (isNotFound(res.error))
    return (
      <NotFoundCard
        text={`No machine ${id} on this control plane.`}
        back={`${BASE}/machines`}
        backLabel="Back to machines"
      />
    );
  const d = res.data;
  const m = d?.machine;
  return (
    <>
      <PageTop
        back={back}
        title={m !== undefined && m.alias !== '' ? m.alias : <Id id={id} full />}
        description={m !== undefined && m.alias !== '' ? <Id id={id} full /> : undefined}
        actions={
          m !== undefined ? (
            <span className="flex items-center gap-3 text-sm">
              <Online online={m.online} />
              <StatusBadge status={m.status} />
            </span>
          ) : undefined
        }
        loadedAt={res.loadedAt}
        loading={res.loading}
        onRefresh={res.refresh}
      />
      {res.error !== null && <ErrorAlert error={res.error} what="this machine" onRetry={res.refresh} />}
      {d === null || m === undefined ? (
        res.error === null && <SkeletonRows rows={8} />
      ) : (
        <>
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-[3fr_2fr]">
            <Section title="Identity">
              <KeyValues
                rows={[
                  ['Owner', <Id id={m.owner_user_id} href={userPath(m.owner_user_id)} full />],
                  ['Tenant', <Id id={m.tenant_id} full />],
                  [
                    'Engine',
                    <span className="inline-flex items-center gap-2 font-mono text-[13px]">
                      {m.engine_version === '' ? 'not reported' : m.engine_version}
                      {m.behind && <Badge variant="outline">Behind</Badge>}
                    </span>,
                  ],
                  [
                    'Key',
                    <span className="font-mono text-[13px]">
                      {m.fingerprint} (version {m.key_version})
                    </span>,
                  ],
                  ['Policy epoch', <span className="font-mono">{m.policy_epoch}</span>],
                  ['Enrolled', <FullTime ms={m.enrolled_ms} now={d.now_ms} />],
                  ['Last seen', <FullTime ms={m.last_seen_ms} now={d.now_ms} />],
                  ...(m.revoked_ms !== null
                    ? ([['Removed', <FullTime ms={m.revoked_ms} now={d.now_ms} />]] as [string, ReactNode][])
                    : []),
                ]}
              />
            </Section>
            <div className="flex flex-col gap-6">
              <Section title="Resources" description="Counts only">
                <Resources d={d} />
              </Section>
              <Section title="Live">
                <p className="text-sm">
                  {d.live.online ? 'Connected now' : 'Not connected'} ·{' '}
                  {plural(d.live.connections, 'connection')} open
                  {d.live.relay_only > 0 && `, ${count(d.live.relay_only)} relay-only`}
                </p>
              </Section>
            </div>
          </div>
          <Section
            title={`Keys (${d.keys.length})`}
            description="Every key this machine held; a recorded key is never admitted again."
            flush
          >
            <DataTable
              caption="Keys"
              columns={[
                { key: 'v', header: 'Version', align: 'right', cell: (k) => k.version },
                {
                  key: 'fp',
                  header: 'Fingerprint',
                  cell: (k) => <span className="font-mono text-[13px]">{k.fingerprint}</span>,
                },
                {
                  key: 'state',
                  header: 'State',
                  cell: (k) =>
                    k.state === 'current' ? (
                      <Badge variant="success">Current</Badge>
                    ) : (
                      <Badge variant="muted">Replaced</Badge>
                    ),
                },
                { key: 'added', header: 'Added', cell: (k) => <Time ms={k.added_ms} now={d.now_ms} /> },
              ]}
              rows={d.keys}
              rowKey={(k) => String(k.version)}
              empty={<Empty>No keys recorded.</Empty>}
            />
          </Section>
          <Section title="Enrollment">
            {d.enrollment === null ? (
              <p className="text-sm text-muted-foreground">
                The enrollment it came from ({m.enrollment_id}) is no longer kept.
              </p>
            ) : (
              <KeyValues
                rows={[
                  [
                    'Id',
                    <Id
                      id={d.enrollment.id}
                      href={withQuery(`${BASE}/enrollments`, { id: d.enrollment.id })}
                      full
                    />,
                  ],
                  ['Status', <StatusBadge status={d.enrollment.status} />],
                  [
                    'Said',
                    `${d.enrollment.os || 'unknown OS'} · engine ${d.enrollment.engine_version || 'unknown'}`,
                  ],
                  ['Network', <span className="font-mono text-[13px]">{d.enrollment.network}</span>],
                  ['Started', <FullTime ms={d.enrollment.created_ms} now={d.now_ms} />],
                  ['Approved', <FullTime ms={d.enrollment.approved_ms} now={d.now_ms} />],
                  [
                    'Approver',
                    <Id
                      id={d.enrollment.approver_user_id}
                      href={
                        d.enrollment.approver_user_id === ''
                          ? undefined
                          : userPath(d.enrollment.approver_user_id)
                      }
                    />,
                  ],
                ]}
              />
            )}
          </Section>
          <Section title="To remove it">
            <div className="flex flex-col gap-2">
              <AdminCommand command={d.revoke_command} />
              <p className="text-xs text-muted-foreground">
                A restore step, run on the host. The owner&apos;s Remove in the dashboard acts at once.
              </p>
            </div>
          </Section>
          <Section
            title={`Recent events (${d.events.length})`}
            actions={
              <Link href={withQuery(`${BASE}/audit`, { machine: id })} className="text-sm font-medium">
                View in audit log →
              </Link>
            }
            flush
          >
            <EventsTable events={d.events} empty={<Empty>No events for this machine.</Empty>} />
          </Section>
        </>
      )}
    </>
  );
}
