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

// System (docs/design/admin.md §3.10): the build, the configuration that
// is safe to show (secrets are named as redacted, never shown), the
// database, the signing keys, and what is live now.

import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/card';
import { DataTable } from '../components/DataTable';
import { FullTime, Id, KeyValues, PageTop, Section, Time } from '../components/bits';
import { Empty, ErrorAlert, SkeletonRows } from '../components/states';
import { bytes, count, duration, plural } from '../lib/format';
import { useResource } from '../lib/resource';

function Mono({ children }: { children: ReactNode }) {
  return <span className="font-mono text-[13px]">{children}</span>;
}

export function SystemPage() {
  const res = useResource('system', (api, s) => api.system(s));
  const d = res.data;
  return (
    <>
      <PageTop title="System" loadedAt={res.loadedAt} loading={res.loading} onRefresh={res.refresh} />
      {res.error !== null && <ErrorAlert error={res.error} what="the system page" onRetry={res.refresh} />}
      {d === null ? (
        res.error === null && <SkeletonRows rows={10} />
      ) : (
        <>
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
            <Section title="Service">
              <KeyValues
                rows={[
                  ['Origin', <Mono>{d.service.public_origin}</Mono>],
                  ['Version', <Mono>{d.service.version}</Mono>],
                  ['Commit', <Mono>{d.service.commit === '' ? 'unknown' : d.service.commit}</Mono>],
                  [
                    'Latest engine',
                    <Mono>
                      {d.service.latest_engine_version === ''
                        ? 'none (not a release build)'
                        : d.service.latest_engine_version}
                    </Mono>,
                  ],
                  ['Started', <FullTime ms={d.service.started_ms} now={d.now_ms} />],
                ]}
              />
            </Section>
            <Section title="Live now">
              <KeyValues
                rows={[
                  ['Engines', count(d.live.engines)],
                  ['Browsers', count(d.live.browsers)],
                  ['Connections', `${count(d.live.connections)} (${count(d.live.relay_only)} relay-only)`],
                  ['Operations in flight', count(d.live.operations)],
                ]}
              />
            </Section>
          </div>
          <Section
            title="Configuration"
            description={
              d.redacted.length > 0 ? (
                <>
                  Set but not shown: <Mono>{d.redacted.join(', ')}</Mono>
                </>
              ) : undefined
            }
          >
            <KeyValues
              rows={[
                ['Public origin', <Mono>{d.config.public_origin}</Mono>],
                [
                  'Resource origins',
                  <Mono>
                    *.{d.config.origin_suffix}
                    {/* 0: none set, the default 443 */}
                    {d.config.origin_port !== 0 && d.config.origin_port !== 443 && `:${d.config.origin_port}`}
                  </Mono>,
                ],
                ['Sign-up', d.config.signup === 'allowlist' ? 'Allowlist' : 'Open'],
                [
                  'Sessions',
                  `idle ${duration(d.config.session_idle_s)}, at most ${duration(d.config.session_absolute_s)}, re-auth within ${duration(d.config.reauth_window_s)}`,
                ],
                ['Proxy headers', d.config.trust_proxy_headers ? 'Trusted' : 'Not trusted'],
                ['Log level', <Mono>{d.config.log_level}</Mono>],
                [
                  'TURN',
                  d.config.turn_urls.length === 0 ? (
                    <span className="text-muted-foreground">none</span>
                  ) : (
                    <span className="flex flex-col">
                      {d.config.turn_urls.map((u) => (
                        <Mono key={u}>{u}</Mono>
                      ))}
                      <span className="text-muted-foreground">
                        credentials last {duration(d.config.turn_ttl_s)}
                      </span>
                    </span>
                  ),
                ],
                [
                  'Relay allowance',
                  d.config.turn_allowance_bytes > 0
                    ? `${bytes(d.config.turn_allowance_bytes)} per user a month for their own machines, ${bytes(d.config.turn_shared_allowance_bytes)} for what is shared with them`
                    : 'none',
                ],
                [
                  'Relay budget',
                  d.config.relay_budget_bytes !== null ? bytes(d.config.relay_budget_bytes) : 'none',
                ],
                [
                  'Providers',
                  <span className="flex flex-col">
                    {d.config.providers.map((p) => (
                      <span key={p.slug}>
                        {p.display_name}{' '}
                        <Mono>
                          ({p.slug}, {p.issuer})
                        </Mono>
                      </span>
                    ))}
                  </span>,
                ],
              ]}
            />
          </Section>
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
            <Section
              title="Database"
              description={`Schema version ${d.database.schema_version} · ${bytes(d.database.size_bytes)}`}
              flush
            >
              <DataTable
                caption="Rows per table"
                columns={[
                  { key: 't', header: 'Table', cell: (r) => <Mono>{r[0]}</Mono> },
                  { key: 'n', header: 'Rows', align: 'right', cell: (r) => count(r[1]) },
                ]}
                rows={Object.entries(d.database.counts).sort((a, b) => a[0].localeCompare(b[0]))}
                rowKey={(r) => r[0]}
                empty={<Empty>No tables counted.</Empty>}
              />
            </Section>
            <Section title={`Migrations (${plural(d.database.migrations.length, 'migration')})`} flush>
              <DataTable
                caption="Migrations"
                columns={[
                  { key: 'v', header: 'Version', align: 'right', cell: (m) => m.version },
                  { key: 'n', header: 'Name', cell: (m) => <Mono>{m.name}</Mono> },
                  { key: 'a', header: 'Applied', cell: (m) => <Time ms={m.applied_ms} now={d.now_ms} /> },
                ]}
                rows={[...d.database.migrations].reverse()}
                rowKey={(m) => String(m.version)}
                empty={<Empty>No migrations recorded.</Empty>}
              />
            </Section>
          </div>
          <Section title="Signing keys" description="The keys the control plane signs grants with." flush>
            <DataTable
              caption="Signing keys"
              columns={[
                { key: 'kid', header: 'Key', cell: (k) => <Id id={k.kid} full /> },
                {
                  key: 'state',
                  header: 'State',
                  cell: (k) =>
                    k.state === 'active' ? (
                      <Badge variant="success">Active</Badge>
                    ) : (
                      <Badge variant="muted">Withdrawn</Badge>
                    ),
                },
                { key: 'created', header: 'Created', cell: (k) => <Time ms={k.created_ms} now={d.now_ms} /> },
                {
                  key: 'withdrawn',
                  header: 'Withdrawn',
                  cell: (k) => <Time ms={k.withdrawn_ms} now={d.now_ms} none="–" />,
                },
              ]}
              rows={d.signing_keys}
              rowKey={(k) => k.kid}
              empty={<Empty>No signing keys.</Empty>}
            />
          </Section>
        </>
      )}
    </>
  );
}
