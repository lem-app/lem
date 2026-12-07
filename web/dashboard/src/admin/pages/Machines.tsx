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

// Machines (docs/design/admin.md §3.4): the engine versions in the field,
// then every machine by id, with its name (the owner's own words) and its
// owner's email (the operator's decision of 2026-12-06). Search by id
// prefix or owner id (in the URL), or by a part of the name or the owner's
// email, which stays in this component's state and never reaches the
// address bar.

import { XIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Badge, Card, Label, Select } from '@/components/ui/card';
import type { MachineRow } from '../api/types';
import { AdminHBars } from '../components/AdminBars';
import { DataTable, Filters, Pager, type Column, type Sort } from '../components/DataTable';
import { FilterInput, Id, Online, PageTop, Section, StatusBadge, Time, UserRef } from '../components/bits';
import { Empty, ErrorAlert, SkeletonRows } from '../components/states';
import { count, plural } from '../lib/format';
import { offsetOf, oneOf, PAGE, sortOf, sortQuery } from '../lib/paging';
import { useResource } from '../lib/resource';
import { machinePath, useQuery } from '../router';

const SORTS = ['enrolled', 'last_seen', 'version', 'name', 'owner'] as const;
const DEFAULT_SORT: Sort = { key: 'enrolled', order: 'desc' };

function columns(now: number): Column<MachineRow>[] {
  return [
    { key: 'id', header: 'Machine', cell: (m) => <Id id={m.id} href={machinePath(m.id)} /> },
    {
      key: 'name',
      header: 'Name',
      sort: 'name',
      firstOrder: 'asc',
      cell: (m) =>
        m.name !== '' ? (
          <span className="inline-block max-w-56 truncate align-bottom" title={m.name}>
            {m.name}
          </span>
        ) : (
          <span className="text-muted-foreground">–</span>
        ),
    },
    {
      key: 'owner',
      header: 'Owner',
      sort: 'owner',
      firstOrder: 'asc',
      cell: (m) => <UserRef id={m.owner_user_id} email={m.owner_email} />,
    },
    { key: 'status', header: 'Status', cell: (m) => <StatusBadge status={m.status} /> },
    { key: 'online', header: 'Online', cell: (m) => <Online online={m.online} /> },
    {
      key: 'version',
      header: 'Engine',
      sort: 'version',
      cell: (m) => (
        <span className="inline-flex items-center gap-2 font-mono text-[13px]">
          {m.engine_version === '' ? '–' : m.engine_version}
          {m.behind && <Badge variant="outline">Behind</Badge>}
        </span>
      ),
    },
    {
      key: 'enrolled',
      header: 'Enrolled',
      sort: 'enrolled',
      cell: (m) => <Time ms={m.enrolled_ms} now={now} />,
    },
    {
      key: 'seen',
      header: 'Last seen',
      sort: 'last_seen',
      cell: (m) => <Time ms={m.last_seen_ms} now={now} />,
    },
  ];
}

export function MachinesPage() {
  const [q, setQ] = useQuery();
  // A part of a name or an owner's email: held here, never in the address bar.
  const [search, setSearch] = useState('');
  const sort = sortOf(q, SORTS, DEFAULT_SORT);
  const offset = offsetOf(q);
  const status = oneOf(q.get('status'), ['active', 'revoked'] as const);
  const online = oneOf(q.get('online'), ['1', '0'] as const);
  const version = q.get('version');
  const prefix = q.get('q') ?? '';
  const owner = q.get('owner') ?? '';
  const params = {
    q: prefix,
    owner,
    search,
    status,
    online,
    version,
    sort: sort.key,
    order: sort.order,
    offset,
    limit: PAGE,
  };
  const res = useResource(`machines:${JSON.stringify(params)}`, (api, s) => api.machines(params, s));
  const d = res.data;
  const filtered =
    prefix !== '' || owner !== '' || search !== '' || status !== null || online !== null || version !== null;
  return (
    <>
      <PageTop
        title="Machines"
        description={d !== null ? plural(d.total, 'machine') : undefined}
        loadedAt={res.loadedAt}
        loading={res.loading}
        onRefresh={res.refresh}
      />
      {res.error !== null && <ErrorAlert error={res.error} what="machines" onRetry={res.refresh} />}
      {d !== null && d.versions.length > 0 && (
        <Section
          title="Engine versions in the field"
          description={
            d.latest_engine_version === ''
              ? 'Active machines. This control plane is not a release build, so no version is called the latest.'
              : `Active machines. The latest release is ${d.latest_engine_version}. Choose a version to list its machines.`
          }
        >
          <AdminHBars
            title="Active machines per engine version"
            rows={d.versions.map((v) => ({
              key: v.version,
              label: v.version === '' ? 'not reported' : v.version,
              value: v.count,
            }))}
            format={(v) => count(v)}
            selected={version}
            onSelect={(k) => {
              // Machines that never reported a version are not a filter.
              if (k !== '') setQ({ version: version === k ? null : k });
            }}
            mark={(k) => (k !== '' && k === d.latest_engine_version ? 'latest' : null)}
          />
        </Section>
      )}
      <Card className="pt-5">
        <Filters>
          <div className="flex min-w-48 flex-col gap-1.5">
            <Label htmlFor="machine-id">Search by machine id</Label>
            <FilterInput
              id="machine-id"
              className="font-mono"
              placeholder="m_01J…"
              value={prefix}
              onCommit={(v) => setQ({ q: v })}
            />
          </div>
          <div className="flex min-w-64 flex-col gap-1.5">
            <Label htmlFor="machine-search">Search by name or owner email</Label>
            <FilterInput
              id="machine-search"
              type="search"
              autoComplete="off"
              placeholder="studio, user@example.org"
              value={search}
              onCommit={(v) => {
                setSearch(v);
                setQ({});
              }}
            />
          </div>
          <div className="flex min-w-48 flex-col gap-1.5">
            <Label htmlFor="machine-owner">Owner (user id)</Label>
            <FilterInput
              id="machine-owner"
              className="font-mono"
              placeholder="u_01J…"
              value={owner}
              onCommit={(v) => setQ({ owner: v })}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="machine-status">Status</Label>
            <Select
              id="machine-status"
              className="w-32"
              value={status ?? ''}
              onChange={(e) => setQ({ status: e.target.value })}
            >
              <option value="">All</option>
              <option value="active">Active</option>
              <option value="revoked">Removed</option>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="machine-online">Online</Label>
            <Select
              id="machine-online"
              className="w-32"
              value={online ?? ''}
              onChange={(e) => setQ({ online: e.target.value })}
            >
              <option value="">All</option>
              <option value="1">Online</option>
              <option value="0">Offline</option>
            </Select>
          </div>
          {version !== null && (
            <Button
              size="sm"
              variant="outline"
              aria-label={`Clear the version filter (${version})`}
              onClick={() => setQ({ version: null })}
            >
              Version {version}
              <XIcon />
            </Button>
          )}
        </Filters>
        {d === null ? (
          res.error === null && <SkeletonRows />
        ) : (
          <>
            <DataTable
              caption="Machines"
              columns={columns(d.now_ms)}
              rows={d.items}
              rowKey={(m) => m.id}
              sort={sort}
              onSort={(s) => setQ(sortQuery(s, DEFAULT_SORT))}
              dim={res.loading}
              empty={
                filtered ? (
                  <Empty
                    action={
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setSearch('');
                          setQ({ q: null, owner: null, status: null, online: null, version: null });
                        }}
                      >
                        Clear filters
                      </Button>
                    }
                  >
                    No machines match these filters.
                  </Empty>
                ) : (
                  <Empty>
                    No machines yet. A machine appears here once its owner adds it from the dashboard.
                  </Empty>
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
