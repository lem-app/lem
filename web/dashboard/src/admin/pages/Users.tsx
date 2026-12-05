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

// Users (docs/design/admin.md §3.2): ids, never emails or names. Search by
// id prefix (in the URL) or find by an exact email, which stays in this
// component's state and never reaches the address bar.

import { MagnifyingGlassIcon, XIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, Input, Label, Select } from '@/components/ui/card';
import type { UserRow } from '../api/types';
import { DataTable, Filters, Pager, type Column, type Sort } from '../components/DataTable';
import { FilterInput, Id, Num, PageTop, StatusBadge, Time } from '../components/bits';
import { Empty, ErrorAlert, SkeletonRows } from '../components/states';
import { bytes, count } from '../lib/format';
import { offsetOf, oneOf, PAGE, sortOf, sortQuery } from '../lib/paging';
import { useResource } from '../lib/resource';
import { userPath, useQuery } from '../router';

const SORTS = ['created', 'last_seen', 'relay'] as const;
const DEFAULT_SORT: Sort = { key: 'created', order: 'desc' };

function columns(now: number): Column<UserRow>[] {
  return [
    { key: 'id', header: 'User', cell: (u) => <Id id={u.id} href={userPath(u.id)} /> },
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

/** Find a user by an exact email: the answer is the user's id, nothing else. */
function FindByEmail() {
  const [text, setText] = useState('');
  const [asked, setAsked] = useState<string | null>(null);
  const res = useResource(`users:email:${asked ?? ''}`, (api, s) =>
    asked === null ? Promise.resolve(null) : api.users({ email: asked }, s),
  );
  return (
    <Card className="p-5">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const v = text.trim();
          setAsked(v === '' ? null : v);
        }}
      >
        <div className="flex min-w-64 flex-1 flex-col gap-1.5">
          <Label htmlFor="find-email">Find by email</Label>
          <Input
            id="find-email"
            type="email"
            autoComplete="off"
            placeholder="alice@example.com"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <Button type="submit" variant="outline">
          <MagnifyingGlassIcon />
          Find
        </Button>
        {asked !== null && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setAsked(null);
              setText('');
            }}
          >
            <XIcon />
            Clear
          </Button>
        )}
      </form>
      <div aria-live="polite" className="mt-3 text-sm empty:mt-0">
        {asked !== null && res.error !== null && <ErrorAlert error={res.error} what="users" />}
        {asked !== null && res.data !== null && res.data.items.length === 0 && (
          <p className="text-muted-foreground">No user has this email.</p>
        )}
        {asked !== null &&
          res.data?.items.map((u) => (
            <p key={u.id} className="flex flex-wrap items-center gap-2">
              <span className="text-muted-foreground">This email belongs to</span>
              <Id id={u.id} href={userPath(u.id)} full />
              <StatusBadge status={u.status} />
            </p>
          ))}
      </div>
    </Card>
  );
}

export function UsersPage() {
  const [q, setQ] = useQuery();
  const sort = sortOf(q, SORTS, DEFAULT_SORT);
  const offset = offsetOf(q);
  const status = oneOf(q.get('status'), ['active', 'disabled'] as const);
  const prefix = q.get('q') ?? '';
  const params = { q: prefix, status, sort: sort.key, order: sort.order, offset, limit: PAGE };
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
      <FindByEmail />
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
                prefix !== '' || status !== null ? (
                  <Empty
                    action={
                      <Button size="sm" variant="outline" onClick={() => setQ({ q: null, status: null })}>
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
          <Num>{count(d.total)}</Num> users in total. Emails and names are only on a user&apos;s own page.
        </p>
      )}
    </>
  );
}
