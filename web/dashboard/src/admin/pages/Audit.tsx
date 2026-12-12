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

// The audit log (docs/design/admin.md §3.9): newest first, 50 a page, by
// event id. Admin views are hidden unless their group is chosen, so reading
// the log does not fill it with its own reads. Filters live in the URL
// (ids, types, times: never an email); times are typed and shown in UTC.

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, Input, Label, Select } from '@/components/ui/card';
import { EventsTable } from '../components/Events';
import { FilterInput, PageTop } from '../components/bits';
import { Empty, ErrorAlert, SkeletonRows } from '../components/states';
import { useResource } from '../lib/resource';
import { useQuery } from '../router';

/** A datetime-local value read as UTC ("2026-12-03T00:00" → ms); null if empty or bad. */
export function utcInputToMs(v: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(v)) return null;
  const ms = Date.parse(`${v.length === 16 ? `${v}:00` : v}Z`);
  return Number.isNaN(ms) ? null : ms;
}

/** ms as a datetime-local value in UTC ("2026-12-03T00:00"). */
export function msToUtcInput(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().slice(0, 16);
}

function numParam(q: URLSearchParams, k: string): number | null {
  const v = q.get(k);
  if (v === null) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function AuditPage() {
  const [q, setQ] = useQuery();
  const group = q.get('group') ?? '';
  const type = q.get('type') ?? '';
  const user = q.get('user') ?? '';
  const machine = q.get('machine') ?? '';
  const enrollment = q.get('enrollment') ?? '';
  const since = numParam(q, 'since_ms');
  const until = numParam(q, 'until_ms');
  const before = numParam(q, 'before');
  // The `before` of each newer page seen, for Newer.
  const [newer, setNewer] = useState<(number | null)[]>([]);
  const params = {
    group,
    type,
    user,
    machine,
    enrollment,
    since_ms: since,
    until_ms: until,
    before,
    limit: 50,
  };
  const res = useResource(`audit:${JSON.stringify(params)}`, (api, s) => api.audit(params, s));
  const d = res.data;
  const filter = (u: Record<string, string | number | null>) => {
    setNewer([]);
    setQ({ ...u, before: null });
  };
  const filtered =
    group !== '' ||
    type !== '' ||
    user !== '' ||
    machine !== '' ||
    enrollment !== '' ||
    since !== null ||
    until !== null;
  return (
    <>
      <PageTop
        title="Audit log"
        description="Newest first. Times in UTC."
        loadedAt={res.loadedAt}
        loading={res.loading}
        onRefresh={res.refresh}
      />
      {res.error !== null && <ErrorAlert error={res.error} what="the audit log" onRetry={res.refresh} />}
      <Card className="pt-5">
        <div className="flex flex-col gap-3 px-5 pb-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="audit-group">Group</Label>
              <Select
                id="audit-group"
                className="w-56"
                value={group}
                onChange={(e) => filter({ group: e.target.value, type: null })}
              >
                <option value="">All but admin views</option>
                {(d?.groups ?? []).map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.label}
                  </option>
                ))}
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="audit-type">Type</Label>
              <Select
                id="audit-type"
                className="w-64 font-mono md:text-[13px]"
                value={type}
                onChange={(e) => filter({ type: e.target.value })}
              >
                <option value="">Any</option>
                {(d?.types ?? (type !== '' ? [type] : [])).map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </Select>
            </div>
            <div className="flex min-w-44 flex-col gap-1.5">
              <Label htmlFor="audit-user">User</Label>
              <FilterInput
                id="audit-user"
                className="font-mono"
                placeholder="u_…"
                value={user}
                onCommit={(v) => filter({ user: v })}
              />
            </div>
            <div className="flex min-w-44 flex-col gap-1.5">
              <Label htmlFor="audit-machine">Machine</Label>
              <FilterInput
                id="audit-machine"
                className="font-mono"
                placeholder="m_…"
                value={machine}
                onCommit={(v) => filter({ machine: v })}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="audit-since">From (UTC)</Label>
              <Input
                id="audit-since"
                type="datetime-local"
                className="w-56"
                value={msToUtcInput(since)}
                onChange={(e) => filter({ since_ms: utcInputToMs(e.target.value) })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="audit-until">To (UTC)</Label>
              <Input
                id="audit-until"
                type="datetime-local"
                className="w-56"
                value={msToUtcInput(until)}
                onChange={(e) => filter({ until_ms: utcInputToMs(e.target.value) })}
              />
            </div>
            {filtered && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  filter({
                    group: null,
                    type: null,
                    user: null,
                    machine: null,
                    enrollment: null,
                    since_ms: null,
                    until_ms: null,
                  })
                }
              >
                Clear
              </Button>
            )}
          </div>
        </div>
        {d === null ? (
          res.error === null && <SkeletonRows rows={10} />
        ) : (
          <>
            <EventsTable
              events={d.items}
              dim={res.loading}
              empty={
                filtered ? (
                  <Empty
                    action={
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          filter({
                            group: null,
                            type: null,
                            user: null,
                            machine: null,
                            enrollment: null,
                            since_ms: null,
                            until_ms: null,
                          })
                        }
                      >
                        Clear filters
                      </Button>
                    }
                  >
                    No events match these filters.
                  </Empty>
                ) : (
                  <Empty>No events yet.</Empty>
                )
              }
            />
            {(before !== null || d.next_before !== null) && (
              <nav aria-label="Pages" className="flex justify-end gap-2 border-t border-border px-5 py-3">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={before === null}
                  onClick={() => {
                    const prev = newer.length > 0 ? (newer[newer.length - 1] ?? null) : null;
                    setNewer((n) => n.slice(0, -1));
                    setQ({ before: prev });
                  }}
                >
                  Newer
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={d.next_before === null}
                  onClick={() => {
                    setNewer((n) => [...n, before]);
                    setQ({ before: d.next_before });
                  }}
                >
                  Older
                </Button>
              </nav>
            )}
          </>
        )}
      </Card>
    </>
  );
}
