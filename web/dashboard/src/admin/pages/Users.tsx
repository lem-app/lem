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

// Users (docs/design/admin.md §3.2): each user's id and email (the
// operator's decision of 2026-12-06), never the name. Search by id prefix
// (in the URL) or by a part of an email, which stays in this component's
// state and never reaches the address bar.

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, Label, Select } from '@/components/ui/card';
import type { UserRow } from '../api/types';
import { DataTable, Filters, Pager, type Column, type Sort } from '../components/DataTable';
import { FilterInput, Id, Num, PageTop, StatusBadge, Time } from '../components/bits';
import { Empty, ErrorAlert, SkeletonRows } from '../components/states';
import { bytes, count } from '../lib/format';
import { offsetOf, oneOf, PAGE, sortOf, sortQuery } from '../lib/paging';
import { useResource } from '../lib/resource';
import { userPath, useQuery } from '../router';

const SORTS = ['created', 'last_seen', 'relay', 'email'] as const;
const DEFAULT_SORT: Sort = { key: 'created', order: 'desc' };

function columns(now: number): Column<UserRow>[] {
  return [
    { key: 'id', header: 'User', cell: (u) => <Id id={u.id} href={userPath(u.id)} /> },
    {
      key: 'email',
      header: 'Email',
      sort: 'email',
      firstOrder: 'asc',
      cell: (u) => (u.email !== '' ? u.email : <span className="text-muted-foreground">–</span>),
    },
    { key: 'provider', header: 'Provider', cell: (u) => u.provider },
    { key: 'status', header: 'Status', cell: (u) => <StatusBadge status={u.status} /> },
    { key: 'plan', header: 'Plan', cell: (u) => u.plan },
    { key: 'created', header: 'Created', sort: 'created', cell: (u) => <Time ms={u.created_ms} now={now} /> },
    {
      key: 'last_seen',
      header: 'Last seen',
      sort: 'last_seen',
      cell: (u) => <Time ms={u.last_seen_ms} now={now} />,
    },
    { key: 'machines', header: 'Machines', align: 'right', cell: (u) => count(u.machines) },
    { key: 'sessions', header: 'Live sessions', align: 'right', cell: (u) => count(u.sessions_live) },
    {
      key: 'relay',
      header: 'Relay, this month',
      sort: 'relay',
      align: 'right',
      cell: (u) => bytes(u.relay_month_bytes),
    },
  ];
}

export function UsersPage() {
  const [q, setQ] = useQuery();
  // The email searched for: held here, never in the address bar.
  const [email, setEmail] = useState('');
  const sort = sortOf(q, SORTS, DEFAULT_SORT);
  const offset = offsetOf(q);
  const status = oneOf(q.get('status'), ['active', 'disabled'] as const);
  const prefix = q.get('q') ?? '';
  const params = { q: prefix, email, status, sort: sort.key, order: sort.order, offset, limit: PAGE };
  const res = useResource(`users:${JSON.stringify(params)}`, (api, s) => api.users(params, s));
  const d = res.data;
  return (
    <>
      <PageTop
        title="Users"
        description={d !== null ? `${count(d.total)} users` : undefined}
        loadedAt={res.loadedAt}
        loading={res.loading}
        onRefresh={res.refresh}
      />
      {res.error !== null && <ErrorAlert error={res.error} what="users" onRetry={res.refresh} />}
      <Card className="pt-5">
        <Filters>
          <div className="flex min-w-56 flex-col gap-1.5">
            <Label htmlFor="user-id">Search by user id</Label>
            <FilterInput
              id="user-id"
              className="font-mono"
              placeholder="u_01J…"
              value={prefix}
              onCommit={(v) => setQ({ q: v })}
            />
          </div>
          <div className="flex min-w-64 flex-col gap-1.5">
            <Label htmlFor="user-email">Search by email</Label>
            <FilterInput
              id="user-email"
              type="search"
              autoComplete="off"
              placeholder="user@example.org"
              value={email}
              onCommit={(v) => {
                setEmail(v);
                setQ({});
              }}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="user-status">Status</Label>
            <Select
              id="user-status"
              className="w-36"
              value={status ?? ''}
              onChange={(e) => setQ({ status: e.target.value })}
            >
              <option value="">All</option>
              <option value="active">Active</option>
              <option value="disabled">Disabled</option>
            </Select>
          </div>
        </Filters>
        {d === null ? (
          res.error === null && <SkeletonRows />
        ) : (
          <>
            <DataTable
              caption="Users"
              columns={columns(d.now_ms)}
              rows={d.items}
              rowKey={(u) => u.id}
              sort={sort}
              onSort={(s) => setQ(sortQuery(s, DEFAULT_SORT))}
              dim={res.loading}
              empty={
                prefix !== '' || email !== '' || status !== null ? (
                  <Empty
                    action={
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setEmail('');
                          setQ({ q: null, status: null });
                        }}
                      >
                        Clear filters
                      </Button>
                    }
                  >
                    No users match these filters.
                  </Empty>
                ) : (
                  <Empty>No users yet. A user appears here after their first sign-in.</Empty>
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
      {d !== null && (
        <p className="text-xs text-muted-foreground">
          <Num>{count(d.total)}</Num> users in total. A name is only on the user&apos;s own page.
        </p>
      )}
    </>
  );
}
