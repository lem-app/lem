// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The deal's own test (lib/deal.mjs), run as the Playwright image is built.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deal, listed, weigher } from '../lib/deal.mjs';

const table = readFileSync(new URL('../lib/slow-tests.txt', import.meta.url), 'utf8');
const list = (project, ...more) => {
  const out = spawnSync('pnpm', ['exec', 'playwright', 'test', '--list', '--reporter=list', `--project=${project}`, ...more], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    env: { ...process.env, RT_ALL_ENGINES: '1' },
  }).stdout;
  return { runs: listed(out), total: Number(/^Total: (\d+) /m.exec(out)[1]) };
};

for (const project of ['chromium', 'firefox', 'webkit']) {
  test(`${project}: every test Playwright lists is in exactly one part, whatever the number of parts`, () => {
    const { runs, total } = list(project);
    assert.ok(total > 100);
    assert.equal([...runs.values()].reduce((a, b) => a + b, 0), total);
    for (const n of [1, 2, 7, 12, 16]) {
      const parts = deal(runs, weigher(table), n);
      assert.equal(parts.length, n);
      assert.deepEqual(parts.flatMap((p) => p.tests).sort(), [...runs.keys()].sort());
      const s = parts.map((p) => p.seconds);
      assert.ok(Math.max(...s) - Math.min(...s) <= Math.max(...[...runs.keys()].map(weigher(table))), `parts of ${s}`);
    }
  });
}

test('Playwright finds every test of a part again by its line, one tagged @security too', () => {
  const { runs } = list('webkit');
  assert.ok([...list('webkit', '--grep', '@security').runs.keys()].filter((t) => runs.has(t)).length > 0);
  const file = join(mkdtempSync(join(tmpdir(), 'deal-')), 'part.txt');
  writeFileSync(file, `${[...runs.keys()].join('\n')}\n`);
  assert.deepEqual(list('webkit', '--test-list', file).runs, runs);
});

test('the deal is the same whatever order the tests are listed in', () => {
  const { runs } = list('firefox');
  assert.deepEqual(deal(runs, weigher(table), 8), deal(new Map([...runs].reverse()), weigher(table), 8));
});

test('the table is read by engine, file and title, not by line; a test it does not name is a usual one', () => {
  const w = weigher('# a comment\n40 [webkit] › a.spec.ts › outer › slow\n');
  assert.equal(w('[webkit] › a.spec.ts:12:3 › outer › slow'), 40);
  assert.equal(w('[webkit] › a.spec.ts:99:1 › outer › slow'), 40);
  assert.equal(w('[firefox] › a.spec.ts:12:3 › outer › slow'), 4);
  assert.equal(w('[webkit] › a.spec.ts:12:3 › outer › other'), 6);
});

test('a test that runs several times is one entry, dealt whole', () => {
  const runs = listed('Listing tests:\n  [webkit] › a.spec.ts:1:1 › x\n  [webkit] › a.spec.ts:1:1 › x\n  [webkit] › b.spec.ts:1:1 › y\nTotal: 3 tests in 2 files\n');
  assert.deepEqual([...runs.values()], [2, 1]);
  assert.deepEqual(deal(runs, () => 5, 2).map((p) => p.tests.length), [1, 1]);
});
