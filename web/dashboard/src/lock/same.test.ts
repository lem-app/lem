// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// @vitest-environment node

/**
 * All that a page of Lock shows, asks and keeps, in every situation of the table and along seeded journeys.
 * scripts/lock-same.sh writes it down for two commits and compares. Here a few of each, twice: what is not the
 * same for one commit says nothing of two.
 */

import { appendFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { journey } from '@/test-lock-journeys';
import { table, type Answers } from '@/test-lock-table';
import { holdStill } from '@/test-still';
import type { askLock as Ask } from './ask';

// The base may ask with the number alone.
const fromOf = (held: { from: number } | number) => (typeof held === 'number' ? held : held.from);
const prepared = vi.hoisted(() => ({ answers: null as unknown }));
vi.mock('./ask', async (real) => {
  const ask = await real<{ askLock: typeof Ask }>();
  const askLock: typeof Ask = async (d, id, held, hand) =>
    prepared.answers === null
      ? ask.askLock(d, id, held, hand)
      : (prepared.answers as Answers)(id, fromOf(held), hand);
  return { ...ask, askLock };
});

// PART: "k/n", the k-th of n parts, one line a record into OUT. ONLY: this record, whole.
const { LOCK_SAME_OUT: out, LOCK_SAME_PART: part = '0/1', LOCK_SAME_ONLY: only } = process.env;
const SEEDED = Number(process.env['LOCK_SAME_SEEDED'] ?? 40_000);
const JOURNEYS = Number(process.env['LOCK_SAME_JOURNEYS'] ?? 2_000);

let situations: Awaited<ReturnType<typeof table>>;

beforeAll(async () => {
  holdStill();
  situations = await table((a) => (prepared.answers = a));
}, 60_000);
afterAll(() => vi.unstubAllGlobals());

function record(name: string): Promise<string[]> {
  const [, kind, seed] = /^(machines|journey) (\d+)$/.exec(name) ?? [];
  if (kind === 'journey') return journey(Number(seed));
  const one = kind === undefined ? situations.all.get(name) : situations.some(Number(seed));
  if (one === undefined) throw new Error(`no record is called "${name}"`);
  return situations.tell(one);
}

function names(seeded: number, journeys: number): string[] {
  const numbered = (kind: string, n: number) => Array.from({ length: n }, (_, i) => `${kind} ${i + 1}`);
  return [...situations.all.keys(), ...numbered('machines', seeded), ...numbered('journey', journeys)];
}

describe.runIf(out === undefined)('a record', () => {
  it('is the same twice, of a situation and of a journey', { timeout: 120_000 }, async () => {
    const some = names(1000, 8).filter((name, i) => i % 199 === 0 || name.startsWith('journey'));
    expect(some.length).toBeGreaterThan(50);
    for (const name of some) expect(await record(name), name).toEqual(await record(name));
  });
});

describe.runIf(out !== undefined)('the records', () => {
  it('are written', { timeout: 3_600_000 }, async () => {
    if (out === undefined) return;
    // A field a line, so that a difference is a few lines.
    if (only !== undefined)
      return writeFileSync(out, `${(await record(only)).join('\n').replaceAll(',"', ',\n    "')}\n`);
    const [k, n] = part.split('/').map(Number);
    for (const name of names(SEEDED, JOURNEYS).filter((_, i) => i % (n ?? 1) === k)) {
      const said = await record(name).catch((e: unknown) => String(e));
      const hash = (lines: string[]) =>
        createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 24);
      appendFileSync(out, `${typeof said === 'string' ? 'failed' : hash(said)} ${name}\n`);
      if (typeof said === 'string') console.error(`${name}: ${said}`);
    }
  });
});
