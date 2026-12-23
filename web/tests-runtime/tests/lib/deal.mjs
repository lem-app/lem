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
//
// The tests of quarantine.json are dealt apart, and each runner runs its part of them once the
// others have ended, in a run of its own whose failures are written down (results/quarantine.json)
// and change no exit status. A test that guards security is never one of them.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const RESULTS = 'results/results.json';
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

/** A listed test's id in quarantine.json. */
export function idOf(test) {
  const [, engine, file, titles] = /^\[(\w+)\] › ([^›]+?):\d+:\d+ › (.*)$/.exec(test);
  return `runtime › ${engine} › ${file} › ${titles}`;
}

/**
 * The listed tests in two: those that block, and those the entries hold. An entry whose file is listed and whose test is
 * not names nothing, where no argument picks among the tests of a file.
 */
export function part(runs, entries, whole) {
  const ids = new Set(entries.map((e) => e.id));
  const held = new Map([...runs].filter(([t]) => ids.has(idOf(t))));
  const blocking = new Map([...runs].filter(([t]) => !held.has(t)));
  const files = new Set([...runs.keys()].map((t) => idOf(t).split(' › ', 3).join(' › ')));
  const found = new Set([...held.keys()].map(idOf));
  const lost = [...ids].filter((id) => whole && files.has(id.split(' › ', 3).join(' › ')) && !found.has(id));
  if (lost.length > 0) throw new Error(`quarantine.json names what is no test now: ${lost.join('; ')}. It was renamed or deleted: change or remove the entry`);
  return { blocking, held };
}

/** The run's JSON report, or null where it left none that can be read. */
function reported() {
  try {
    return JSON.parse(readFileSync(RESULTS, 'utf8'));
  } catch {
    return null;
  }
}

/** What a run's JSON report says of each test in it, by the test's id. */
export function outcomes(report) {
  const seen = new Map();
  const walk = (suite, path) => {
    for (const s of suite.suites ?? []) walk(s, [...path, s.title]);
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests) {
        const id = ['runtime', t.projectName, ...path, spec.title].join(' › ');
        const o = seen.get(id) ?? { runs: 0, failed: 0, error: '' };
        seen.set(id, o);
        if (t.status === 'skipped' || t.results.length === 0) continue;
        o.runs += 1;
        if (t.status === 'expected') continue;
        o.failed += 1;
        o.error ||= (t.results[0].error?.message ?? t.results[0].status).replace(/\u001b\[[0-9;]*m/g, '').slice(0, 4000);
      }
    }
  };
  for (const file of report?.suites ?? []) walk(file, [file.title]);
  return seen;
}

function main([share, ...args]) {
  const [, k, n] = (/^([1-9]\d*)\/([1-9]\d*)$/.exec(share ?? '') ?? []).map(Number);
  if (!n || k > n) throw new Error(`the part is <k>/<n> with 1 <= k <= n, not ${share}`);
  const playwright = (more, stdio, end) => spawnSync('pnpm', ['exec', 'playwright', 'test', ...args, ...more], { stdio, encoding: 'utf8', maxBuffer: 1 << 28, ...end });

  const read = (more) => {
    const list = playwright(['--list', '--reporter=list', '--pass-with-no-tests', ...more], ['ignore', 'pipe', 'inherit']);
    const runs = listed(list.stdout ?? '');
    const all = count(runs, runs.keys());
    const total = /^Total: (\d+) tests? in /m.exec(list.stdout ?? '');
    if (list.status !== 0 || !total || Number(total[1]) !== all) {
      process.stdout.write(list.stdout ?? '');
      throw new Error(`the tests could not be listed (exit ${list.status}; ${all} read of ${total?.[1] ?? 'no total'})`);
    }
    return runs;
  };
  const count = (runs, tests) => [...tests].reduce((a, t) => a + runs.get(t), 0);

  const runs = read([]);
  const entries = JSON.parse(readFileSync(fileURLToPath(new URL('../quarantine.json', import.meta.url)), 'utf8'));
  const { blocking, held } = part(runs, entries, args.every((a) => /^--(config=.*|project=.*|fully-parallel|repeat-each=.*|retries=.*)$/.test(a)));
  if (held.size > 0) {
    const guards = [...read(['--grep', '@security']).keys()].filter((t) => held.has(t));
    if (guards.length > 0) throw new Error(`a test tagged @security is never quarantined, and quarantine.json names ${guards.map(idOf).join('; ')}: remove the entry, and fix the test or its cause`);
  }
  const weigh = weigher(readFileSync(fileURLToPath(new URL('./slow-tests.txt', import.meta.url)), 'utf8'));
  // The launcher copies the results out of every runner.
  mkdirSync('results', { recursive: true });

  const mine = deal(blocking, weigh, n)[k - 1];
  const want = count(blocking, mine.tests);
  console.log(`deal: part ${k} of ${n} has ${want} of the ${count(blocking, blocking.keys())} tests, about ${mine.seconds} s`);
  const file = 'results/deal.txt';
  let status = 0;
  let wrong = '';
  if (want > 0) {
    writeFileSync(file, mine.tests.join('\n') + '\n');
    rmSync(RESULTS, { force: true });
    const run = playwright(['--test-list', file], 'inherit');
    if (run.status !== 0) status = run.status || 1;
    else {
      const { expected, unexpected, flaky, skipped } = JSON.parse(readFileSync(RESULTS, 'utf8')).stats;
      const ran = expected + unexpected + flaky + skipped;
      if (ran !== want) wrong = `Playwright took ${ran} tests of the ${want} dealt to part ${k} of ${n}`;
    }
  }

  const apart = deal(held, weigh, n)[k - 1].tests;
  if (apart.length > 0) {
    console.log(`deal: quarantined here: ${apart.length}, run now and stopping nobody`);
    if (existsSync(RESULTS)) renameSync(RESULTS, `${RESULTS}.kept`);
    writeFileSync(file, apart.join('\n') + '\n');
    const run = playwright(['--test-list', file, '--retries=0', '--output=results/quarantine-artifacts', '--global-timeout=240000'], ['ignore', 'pipe', 'pipe'], { timeout: 300_000, killSignal: 'SIGKILL' });
    process.stdout.write(`${run.stdout ?? ''}${run.stderr ?? ''}`.trimEnd().replace(/^/gm, 'quarantine | ') + '\n');
    const seen = outcomes(reported());
    rmSync(RESULTS, { force: true });
    if (existsSync(`${RESULTS}.kept`)) renameSync(`${RESULTS}.kept`, RESULTS);
    const rows = apart.map((t) => {
      const { id, issue, until } = entries.find((e) => e.id === idOf(t));
      return { id, issue, until, ...(seen.get(id)?.runs ? seen.get(id) : { runs: 0, failed: 0, error: `the run of the quarantined tests ended ${run.status ?? run.signal} without it` }) };
    });
    writeFileSync('results/quarantine.json', JSON.stringify(rows, null, 1) + '\n');
  }
  if (wrong) throw new Error(wrong);
  return status;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`deal: ${e.message}`);
    process.exitCode = 1;
  }
}
