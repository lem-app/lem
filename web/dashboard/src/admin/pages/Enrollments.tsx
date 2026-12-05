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

// Enrollments (docs/design/admin.md §3.6): what the control plane still
// keeps. The network, never the address; no hostname; no code.

import { XIcon } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { Badge, Card, Label, Select } from '@/components/ui/card';
import type { EnrollmentRow } from '../api/types';
import { DataTable, Filters, Pager, type Column } from '../components/DataTable';
import { Id, PageTop, StatusBadge, Time } from '../components/bits';
import { Empty, ErrorAlert, SkeletonRows } from '../components/states';
import { duration, plural } from '../lib/format';
import { offsetOf, oneOf, PAGE } from '../lib/paging';
import { useResource } from '../lib/resource';
import { machinePath, userPath, useQuery } from '../router';

const STATUSES = ['pending', 'approved', 'confirmed', 'denied'] as const;

/** The status shown: Expired when a pending or approved one passed its expiry. */
export function shownStatus(e: Pick<EnrollmentRow, 'status' | 'expired'>): string {
  return e.expired && (e.status === 'pending' || e.status === 'approved') ? 'expired' : e.status;
}

function columns(now: number): Column<EnrollmentRow>[] {
  return [
    { key: 'id', header: 'Enrollment', cell: (e) => <Id id={e.id} /> },
    {
      key: 'status',
      header: 'Status',
      cell: (e) => (
        <span className="inline-flex items-center gap-1.5">
          <StatusBadge status={shownStatus(e)} />
          {e.not_polling && <Badge variant="warning">Not polling</Badge>}
        </span>
      ),
    },
    {
      key: 'said',
      header: 'OS · engine',
      cell: (e) => (
        <span className="font-mono text-[13px]">
          {e.os === '' ? '–' : e.os} · {e.engine_version === '' ? '–' : e.engine_version}
        </span>
      ),
    },
    {
      key: 'net',
      header: 'Network',
      cell: (e) => <span className="font-mono text-[13px]">{e.network}</span>,
    },
    { key: 'created', header: 'Started', cell: (e) => <Time ms={e.created_ms} now={now} /> },
    { key: 'expires', header: 'Expires', cell: (e) => <Time ms={e.expires_ms} now={now} /> },
    { key: 'poll', header: 'Last poll', cell: (e) => <Time ms={e.last_poll_ms} now={now} /> },
    {
      key: 'approver',
      header: 'Approver',
      cell: (e) => (
        <Id
          id={e.approver_user_id}
          href={e.approver_user_id === '' ? undefined : userPath(e.approver_user_id)}
        />
      ),
    },
    {
      key: 'machine',
      header: 'Machine',
      cell: (e) =>
        e.machine_id !== '' ? (
          <Id id={e.machine_id} href={machinePath(e.machine_id)} />
        ) : e.replaces_machine_id !== '' ? (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            replaces <Id id={e.replaces_machine_id} href={machinePath(e.replaces_machine_id)} />
          </span>
        ) : (
          <span className="text-muted-foreground">–</span>
        ),
    },
  ];
}

export function EnrollmentsPage() {
  const [q, setQ] = useQuery();
  const status = oneOf(q.get('status'), STATUSES);
  const id = q.get('id') ?? '';
  const offset = offsetOf(q);
  const params = { status, id, offset, limit: PAGE };
  const res = useResource(`enrollments:${JSON.stringify(params)}`, (api, s) => api.enrollments(params, s));
  const d = res.data;
  const filtered = status !== null || id !== '';
  return (
    <>
      <PageTop
        title="Enrollments"
        description={
          d !== null
            ? `${plural(d.total, 'enrollment')} kept. Others are deleted ${duration(d.retention_s)} after they expire, unless a machine came from one.`
            : undefined
        }
        loadedAt={res.loadedAt}
        loading={res.loading}
        onRefresh={res.refresh}
      />
      {res.error !== null && <ErrorAlert error={res.error} what="enrollments" onRetry={res.refresh} />}
      <Card className="pt-5">
        <Filters>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="enrollment-status">Status</Label>
            <Select
              id="enrollment-status"
              className="w-36"
              value={status ?? ''}
              onChange={(e) => setQ({ status: e.target.value })}
            >
              <option value="">All</option>
              <option value="pending">Pending</option>
              <option value="approved">Approved</option>
              <option value="confirmed">Confirmed</option>
              <option value="denied">Denied</option>
            </Select>
          </div>
          {id !== '' && (
            <Button
              size="sm"
              variant="outline"
              aria-label={`Clear the enrollment filter (${id})`}
              onClick={() => setQ({ id: null })}
            >
              <span className="font-mono">{id}</span>
              <XIcon />
            </Button>
          )}
        </Filters>
        {d === null ? (
          res.error === null && <SkeletonRows />
        ) : (
          <>
            <DataTable
              caption="Enrollments"
              columns={columns(d.now_ms)}
              rows={d.items}
              rowKey={(e) => e.id}
              dim={res.loading}
              empty={
                filtered ? (
                  <Empty
                    action={
                      <Button size="sm" variant="outline" onClick={() => setQ({ status: null, id: null })}>
                        Clear filters
                      </Button>
                    }
                  >
                    No enrollments match these filters.
                  </Empty>
                ) : (
                  <Empty>No enrollments kept. One appears when a machine starts to enrol.</Empty>
                )
              }
            />
            <Pager
              offset={offset}
              limit={PAGE}
              shown={d.items.length}
              total={d.total}
              onOffset={(o) => setQ({ offset: o === 0 ? null : o })}
            />
          </>
        )}
      </Card>
    </>
  );
}
