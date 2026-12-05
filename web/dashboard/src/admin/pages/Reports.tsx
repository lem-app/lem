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

// Abuse reports (feat/cp-entitlements), newest first. A report's own words
// stay hidden until Show text: one audited read per report, shown inline
// and never put in the URL. Acting on a report is a lem-control admin
// command on the host.

import { EyeIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Badge, Card } from '@/components/ui/card';
import { describeError } from '../api/client';
import type { ReportRow } from '../api/types';
import { DataTable, Pager, type Column } from '../components/DataTable';
import { Id, PageTop, Time } from '../components/bits';
import { Empty, ErrorAlert, SkeletonRows } from '../components/states';
import { bytes, plural } from '../lib/format';
import { offsetOf, PAGE } from '../lib/paging';
import { useApi, useResource } from '../lib/resource';
import { userPath, useQuery } from '../router';

/** Show text: one report's own words, read when asked. */
function RevealText({ id, size }: { id: string; size: number }) {
  const api = useApi();
  const [state, setState] = useState<{ text: string } | { error: string } | 'loading' | null>(null);
  if (size === 0) return <span className="text-muted-foreground">no text</span>;
  if (state === null || state === 'loading')
    return (
      <Button
        size="xs"
        variant="outline"
        disabled={state === 'loading'}
        aria-label={`Show the text of report ${id} (${bytes(size)})`}
        onClick={() => {
          setState('loading');
          api.reportText(id).then(
            (r) => setState({ text: r.text }),
            (e: unknown) => setState({ error: describeError(e, 'the report’s text') }),
          );
        }}
      >
        <EyeIcon />
        Show text
        <span className="font-normal text-muted-foreground">{bytes(size)}</span>
      </Button>
    );
  if ('error' in state) return <span className="text-xs text-red-700">{state.error}</span>;
  return (
    <div className="max-h-48 max-w-md min-w-64 overflow-y-auto rounded-md border border-border bg-subtle px-3 py-2 text-[13px] break-words whitespace-pre-wrap">
      {state.text}
    </div>
  );
}

/** Who a report names: the user, the grant, or both. */
function Subject({ r }: { r: ReportRow }) {
  if (r.subject_user_id === '' && r.subject_grant_id === '')
    return <span className="text-muted-foreground">–</span>;
  return (
    <span className="flex flex-col gap-0.5">
      {r.subject_user_id !== '' && <Id id={r.subject_user_id} href={userPath(r.subject_user_id)} />}
      {r.subject_grant_id !== '' && (
        <span className="inline-flex items-center gap-1 text-muted-foreground">
          grant <Id id={r.subject_grant_id} />
        </span>
      )}
    </span>
  );
}

function columns(now: number): Column<ReportRow>[] {
  return [
    { key: 'id', header: 'Report', cell: (r) => <Id id={r.id} /> },
    { key: 'created', header: 'Received', cell: (r) => <Time ms={r.created_ms} now={now} /> },
    { key: 'reason', header: 'Reason', cell: (r) => <Badge variant="outline">{r.reason}</Badge> },
    {
      key: 'reporter',
      header: 'Reporter',
      cell: (r) =>
        r.reporter_user_id === '' ? (
          <span className="text-muted-foreground">anonymous visitor</span>
        ) : (
          <Id id={r.reporter_user_id} href={userPath(r.reporter_user_id)} />
        ),
    },
    { key: 'subject', header: 'Subject', cell: (r) => <Subject r={r} /> },
    { key: 'text', header: 'Text', cell: (r) => <RevealText id={r.id} size={r.text_bytes} /> },
  ];
}

export function ReportsPage() {
  const [q, setQ] = useQuery();
  const offset = offsetOf(q);
  const params = { offset, limit: PAGE };
  const res = useResource(`reports:${JSON.stringify(params)}`, (api, s) => api.reports(params, s));
  const d = res.data;
  return (
    <>
      <PageTop
        title="Reports"
        description={d !== null ? `${plural(d.total, 'abuse report')}, newest first.` : undefined}
        loadedAt={res.loadedAt}
        loading={res.loading}
        onRefresh={res.refresh}
      />
      <p className="text-sm text-secondary-foreground">
        Act with <code className="font-mono">lem-control admin</code>: disallow the user, or{' '}
        <code className="font-mono">entitle &lt;user&gt;</code> to suspend publishing. A report&apos;s text is
        shown on request, and each read is recorded in the audit log.
      </p>
      {res.error !== null && <ErrorAlert error={res.error} what="reports" onRetry={res.refresh} />}
      <Card>
        {d === null ? (
          res.error === null && <SkeletonRows />
        ) : (
          <>
            <DataTable
              caption="Abuse reports"
              columns={columns(d.now_ms)}
              rows={d.items}
              rowKey={(r) => r.id}
              dim={res.loading}
              empty={<Empty>No abuse reports.</Empty>}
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
