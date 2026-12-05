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

// Audit events as a table: the audit log, and a user's or machine's recent
// events (docs/design/admin.md §3.3, §3.5, §3.9).

import type { ReactNode } from 'react';
import type { AuditEvent } from '../api/types';
import { withQuery, machinePath, userPath, BASE } from '../router';
import { utcShort } from '../lib/format';
import { DataTable, type Column } from './DataTable';
import { Id, Link } from './bits';

/** The event's other fields, as "key value" pairs, in a fixed order. */
export function eventDetail(e: AuditEvent): string[] {
  const out: string[] = [];
  if (e.reason !== '') out.push(e.reason);
  if (e.client !== '') out.push(e.client);
  if (e.alias !== '')
    out.push(e.previous_alias !== '' ? `“${e.previous_alias}” → “${e.alias}”` : `“${e.alias}”`);
  if (e.session_sid !== '') out.push(`session ${e.session_sid}`);
  if (e.kid !== '') out.push(`key ${e.kid}`);
  if (e.entry_id !== '') out.push(`entry ${e.entry_id}`);
  if (e.tenant_id !== '' && e.actor_user_id === '') out.push(`tenant ${e.tenant_id}`);
  return out;
}

function eventColumns(): Column<AuditEvent>[] {
  return [
    { key: 'id', header: '#', align: 'right', cell: (e) => e.id },
    {
      key: 'at',
      header: 'Time (UTC)',
      cell: (e) => (
        <time dateTime={new Date(e.at_ms).toISOString()} className="font-mono text-[13px] tabular-nums">
          {utcShort(e.at_ms)}
        </time>
      ),
    },
    {
      key: 'type',
      header: 'Event',
      cell: (e) => (
        <Link href={withQuery(`${BASE}/audit`, { type: e.type })} className="font-mono text-[13px]">
          {e.type}
        </Link>
      ),
    },
    {
      key: 'user',
      header: 'User',
      cell: (e) => (
        <Id id={e.actor_user_id} href={e.actor_user_id === '' ? undefined : userPath(e.actor_user_id)} />
      ),
    },
    {
      key: 'machine',
      header: 'Machine',
      cell: (e) => (
        <Id id={e.machine_id} href={e.machine_id === '' ? undefined : machinePath(e.machine_id)} />
      ),
    },
    {
      key: 'enrollment',
      header: 'Enrollment',
      cell: (e) => (
        <Id
          id={e.enrollment_id}
          href={
            e.enrollment_id === '' ? undefined : withQuery(`${BASE}/enrollments`, { id: e.enrollment_id })
          }
        />
      ),
    },
    {
      key: 'detail',
      header: 'Detail',
      cell: (e) => (
        <span className="font-mono text-[13px] text-secondary-foreground">{eventDetail(e).join(' · ')}</span>
      ),
    },
  ];
}

export function EventsTable({
  events,
  empty,
  dim,
}: {
  events: AuditEvent[];
  empty: ReactNode;
  dim?: boolean;
}) {
  return (
    <DataTable
      caption="Audit events"
      columns={eventColumns()}
      rows={events}
      rowKey={(e) => String(e.id)}
      empty={empty}
      dim={dim}
    />
  );
}
