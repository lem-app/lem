// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Playwright's --shard deals tests by count, in file order, so the slow specs that stand together
// in the alphabet land on one runner: half of a CI job waited minutes for the other half. This
// deals the same list by seconds, each test to the runner with the least so far.
//
//   node lib/deal.mjs <k>/<n> [playwright test arguments]
//
// Every runner lists the same tests and makes the same deal, and runs its own part of it. A part
// that ran another number of tests than it was dealt fails, as Playwright skips a line of a
// --test-list that matches nothing without a word.

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const USUAL = { chromium: 4, firefox: 4, webkit: 6 };

/** The tests of `playwright test --list`, a line each: a repeated test is listed once for each time it runs. */
export function listed(out) {
  const runs = new Map();
  for (const l of out.split('\n')) {
    const t = l.trim();
    if (/^\[\w+\] › /.test(t)) runs.set(t, (runs.get(t) ?? 0) + 1);
  }
  return runs;
}

/** What the table says a listed test takes, by its name without the line it stands on. */
export function weigher(table) {
  const slow = new Map();
  for (const l of table.split('\n')) {
    const m = /^(\d+) (\[\w+\] › .+)$/.exec(l);
    if (m) slow.set(m[2], Number(m[1]));
  }
  return (test) => slow.get(test.replace(/^(\[\w+\] › [^›]+?):\d+:\d+ › /, '$1 › ')) ?? USUAL[/^\[(\w+)\]/.exec(test)[1]] ?? 5;
}

/** The tests in n parts. The heaviest first, equals in the order of their names, so that every runner deals alike. */
export function deal(runs, weigh, n) {
  const parts = Array.from({ length: n }, () => ({ seconds: 0, tests: [] }));
  const order = [...runs].map(([test, times]) => ({ test, seconds: weigh(test) * times }));
  order.sort((a, b) => b.seconds - a.seconds || (a.test < b.test ? -1 : 1));
  for (const { test, seconds } of order) {
    const least = parts.reduce((x, y) => (y.seconds < x.seconds ? y : x));
    least.tests.push(test);
    least.seconds += seconds;
  }
  return parts;
}

function main([part, ...args]) {
  const [, k, n] = (/^([1-9]\d*)\/([1-9]\d*)$/.exec(part ?? '') ?? []).map(Number);
  if (!n || k > n) throw new Error(`the part is <k>/<n> with 1 <= k <= n, not ${part}`);
  const playwright = (more, stdio) => spawnSync('pnpm', ['exec', 'playwright', 'test', ...args, ...more], { stdio, encoding: 'utf8', maxBuffer: 1 << 28 });

  const list = playwright(['--list', '--reporter=list', '--pass-with-no-tests'], ['ignore', 'pipe', 'inherit']);
  const runs = listed(list.stdout ?? '');
  const all = [...runs.values()].reduce((a, b) => a + b, 0);
  const total = /^Total: (\d+) tests? in /m.exec(list.stdout ?? '');
  if (list.status !== 0 || !total || Number(total[1]) !== all) {
    process.stdout.write(list.stdout ?? '');
    throw new Error(`the tests could not be listed (exit ${list.status}; ${all} read of ${total?.[1] ?? 'no total'})`);
  }
  const mine = deal(runs, weigher(readFileSync(fileURLToPath(new URL('./slow-tests.txt', import.meta.url)), 'utf8')), n)[k - 1];
  const want = mine.tests.reduce((a, t) => a + runs.get(t), 0);
  console.log(`deal: part ${k} of ${n} has ${want} of the ${all} tests, about ${mine.seconds} s`);
  if (want === 0) {
    // The launcher copies the results out of every runner.
    mkdirSync('results', { recursive: true });
    return 0;
  }

  const file = '/tmp/lem-deal.txt';
  writeFileSync(file, mine.tests.join('\n') + '\n');
  rmSync('results/results.json', { force: true });
  const run = playwright(['--test-list', file], 'inherit');
  if (run.status !== 0) return run.status || 1;
  const { expected, unexpected, flaky, skipped } = JSON.parse(readFileSync('results/results.json', 'utf8')).stats;
  const ran = expected + unexpected + flaky + skipped;
  if (ran !== want) throw new Error(`Playwright took ${ran} tests of the ${want} dealt to part ${k} of ${n}`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`deal: ${e.message}`);
    process.exitCode = 1;
  }
}
