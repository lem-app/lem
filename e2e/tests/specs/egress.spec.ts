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

// Nothing in the topology reaches outside it. Runs after every other project
// (playwright.config.ts), so the DNS log covers the whole run.
//
// Connections: the network is `internal`, so no container has a route out;
// scripts/e2e.sh also checks that before the run. DNS: the only resolver,
// dnsmasq, has no upstream and logs every query with its client address, so
// any attempt to reach a host by name shows up here even though it failed.

import { readFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { connect } from 'node:net';
import { SECURE, expect, test } from '../lib/fixtures.ts';
import { IP, isTopologyName } from '../lib/topology.ts';

const PROBE_NAME = 'e2e-egress-probe.invalid';

interface Query {
  client: string;
  name: string;
}

function dnsQueries(): Query[] {
  const out: Query[] = [];
  for (const line of readFileSync('/logs/dnsmasq.log', 'utf8').split('\n')) {
    const m = /query\[[A-Z0-9]+\] (\S+) from (\S+)/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) out.push({ name: m[1], client: m[2] });
  }
  return out;
}

const nameOf = new Map<string, string>(Object.entries(IP).map(([k, v]) => [v, k]));

function outside(queries: Query[]): string[] {
  const s = new Set<string>();
  for (const q of queries) {
    if (q.name === PROBE_NAME || isTopologyName(q.name)) continue;
    s.add(`${nameOf.get(q.client) ?? q.client} resolved ${q.name}`);
  }
  return [...s].sort();
}

function tryConnect(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const s = connect({ host, port, timeout: 3000 });
    s.on('connect', () => {
      s.destroy();
      resolve('connected');
    });
    s.on('timeout', () => {
      s.destroy();
      resolve('timeout');
    });
    s.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
  });
}

test.describe('egress', () => {
  test('the topology network has no route out', async () => {
    const results: Record<string, string> = {};
    for (const [host, port] of [
      ['1.1.1.1', 443],
      ['8.8.8.8', 53],
      ['2606:4700:4700::1111', 443],
    ] as const) {
      results[`${host}:${port}`] = await tryConnect(host, port);
    }
    let resolved = 'no';
    try {
      await lookup(PROBE_NAME);
      resolved = 'yes';
    } catch {
      // expected: the topology's DNS knows only its own names
    }
    for (const [k, v] of Object.entries(results)) {
      expect(v, `${SECURE} ${k} was reachable`).not.toBe('connected');
    }
    expect(resolved, `${SECURE} a name outside the topology resolved`).toBe('no');
  });

  test('no server-side container resolved a name outside the topology', async () => {
    const queries = dnsQueries();
    expect(queries.length, 'the DNS log is empty: is dnsmasq logging?').toBeGreaterThan(0);
    expect(outside(queries.filter((q) => q.client !== IP.playwright)), `${SECURE} names outside the topology`).toEqual(
      [],
    );
  });

  test('the browser resolved no name outside the topology', async () => {
    const queries = dnsQueries().filter((q) => q.client === IP.playwright);
    expect(queries.length, 'no DNS queries from the browser container').toBeGreaterThan(0);
    expect(outside(queries), `${SECURE} names outside the topology`).toEqual([]);
  });
});
