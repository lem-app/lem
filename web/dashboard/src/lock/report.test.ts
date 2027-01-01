// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LockReport } from '@/api/types';
import { joined, sharesIn, toldIn } from './report';

it('that was refused what it was handed says so in one part, and that counts for all of them', () => {
  const said = { state: 'on', key: 'k', refused: 'gap', more: true } as LockReport;
  const rest = { state: 'on', key: 'k' } as LockReport;
  expect(joined(said, rest)).toMatchObject({ refused: 'gap' });
  expect(joined(rest, said)).toMatchObject({ refused: 'gap' });
  const list = { state: 'on', key: 'k', roster_refused: 'fork', more: true } as LockReport;
  expect(joined(list, rest)).toMatchObject({ roster_refused: 'fork' });
});

it.each(['machine_grants_cut', 'links_cut'])('that has more access than it told says so: %s', (cut) => {
  const said = { state: 'on', key: 'k', machine_grants: [], links: [] } as unknown as LockReport;
  expect(toldIn(said).accessCut).toBe(false);
  expect(toldIn({ ...said, [cut]: true }).accessCut).toBe(true);
});

const vectors = JSON.parse(
  readFileSync(new URL('../../../../protocol/lock-messages-v1.json', import.meta.url), 'utf8'),
) as {
  messages: { id: string; type: string; ok: boolean; json: string }[];
  chains: { id: string; parts: string[]; shares?: 'all' | 'cut' | 'unread' }[];
};

const part = (id: string): LockReport =>
  JSON.parse(vectors.messages.find((m) => m.id === id)?.json ?? 'null') as LockReport;

const [app, terminal] = [
  {
    id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9V1',
    resource: 'app_01JDX5Q0Z8K3M4N5P6R7S8T9VW',
    grantee: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9AC',
    role: 'app.user',
    notAfter: 1795886410123,
    held: true,
    ended: false,
  },
  {
    id: 'shr_01JDX5Q0Z8K3M4N5P6R7S8T9V2',
    resource: 'trm_01JDX5Q0Z8K3M4N5P6R7S8T9VX',
    grantee: 'u_01JDX5Q0Z8K3M4N5P6R7S8T9AD',
    role: 'terminal.viewer',
    notAfter: 1795972810000,
    held: false,
    ended: true,
  },
];

describe('the shares a machine tells of (protocol/lock-messages-v1.json)', () => {
  const reports = vectors.chains.filter((c) => c.shares !== undefined);

  it('has each kind there is', () => {
    expect(new Set(reports.map((c) => c.shares))).toEqual(new Set(['all', 'cut', 'unread']));
    expect(reports.some((c) => c.parts.length > 1)).toBe(true);
  });

  it.each(reports.map((c) => [c.id, c] as const))('%s', (_, c) => {
    let whole: LockReport | null = null;
    for (const id of c.parts) {
      whole = joined(whole, part(id));
      // A part that is not the last says nothing of them, which is not that there are none.
      if (id !== c.parts.at(-1)) expect(sharesIn(whole).shares).toBeNull();
    }
    if (whole === null) throw new Error('no parts');
    expect(whole).toMatchObject({ seq: 3, first: expect.any(String), genesis: expect.any(String) });
    expect(sharesIn(whole)).toEqual({
      shares: c.shares === 'unread' ? null : c.shares === 'cut' ? [app] : [app, terminal],
      sharesCut: c.shares === 'cut',
    });
  });

  it('none is not the same as not told', () => {
    expect(sharesIn(part('report-no-shares')).shares).toEqual([]);
    expect(sharesIn(part('report-never-on')).shares).toEqual([]);
    expect(sharesIn(undefined).shares).toBeNull();
    // Nor is a list believed that comes before the last part.
    expect(sharesIn({ ...part('report-more'), shares: [] }).shares).toBeNull();
  });
});
