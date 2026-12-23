// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The quarantine's own test (lib/deal.mjs), run as the Playwright image is built: planted tests, some of them on a planted
// list, through the program the suite's runners start.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const TESTS = fileURLToPath(new URL('..', import.meta.url));
const SHAKY = 'runtime › chromium › held.spec.ts › shaky';
const entry = (id) => ({ id, since: '2026-12-23', until: '2027-01-06', issue: 900, cause: 'unknown', evidence: [] });

/** A run of the chromium plants with these ids quarantined (null: no list), one part unless told, in a copy of its own. */
async function run(ids, { env = {}, part = '1/1', project = 'chromium', args = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'held-'));
  for (const d of ['lib', 'meta', 'package.json']) cpSync(join(TESTS, d), join(dir, d), { recursive: true });
  symlinkSync(join(TESTS, 'node_modules'), join(dir, 'node_modules'));
  if (ids) writeFileSync(join(dir, 'quarantine.json'), JSON.stringify(ids.map(entry)));
  const r = await new Promise((done) => {
    execFile('node', ['lib/deal.mjs', part, '--config=meta/held.config.ts', `--project=${project}`, ...args], { cwd: dir, env: { ...process.env, ...env } }, (e, stdout, stderr) =>
      done({ status: e ? e.code : 0, out: stdout + stderr }),
    );
  });
  const json = (f) => (existsSync(join(dir, 'results', f)) ? JSON.parse(readFileSync(join(dir, 'results', f), 'utf8')) : null);
  return { ...r, rows: json('quarantine.json'), results: r.status === 0 ? json('results.json') : null };
}

describe('the quarantine', { concurrency: 4 }, () => {
  test('a quarantined test that fails stops nobody, and is written down with what it failed with', async () => {
    const r = await run([SHAKY], { env: { HELD_FAIL: 'shaky' } });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.rows.length, 1);
    const { error, ...row } = r.rows[0];
    assert.deepEqual(row, { id: SHAKY, issue: 900, until: '2027-01-06', runs: 1, failed: 1 });
    assert.match(error, /the shaky plant fails/);
  });

  test('it runs once, after the others, and its lines are no lines of the blocking run', async () => {
    const r = await run([SHAKY], { env: { HELD_FAIL: 'shaky' } });
    assert.match(r.out, /^Running 4 tests/m);
    assert.match(r.out, /^quarantine \| +✘ +1 \[chromium\] › meta\/held\.spec\.ts:\d+:\d+ › shaky/m);
    assert.doesNotMatch(r.out, /^ +[✘✓].*held\.spec\.ts.* shaky( |$)/m);
    assert.doesNotMatch(r.out, /retry #1/);
    assert.equal(r.results.stats.expected, 4);
  });

  test('one that passes is written down too, and a list that holds nothing here leaves no record', async () => {
    assert.deepEqual((await run([SHAKY])).rows[0], { id: SHAKY, issue: 900, until: '2027-01-06', runs: 1, failed: 0, error: '' });
    assert.equal((await run([])).rows, null);
    assert.equal((await run([SHAKY], { project: 'webkit' })).rows, null);
  });

  for (const [what, fail] of [
    ['fails every attempt', 'steady'],
    ['passes only on its retry', 'flake'],
    ['of the same title in another file fails', 'shaky-too'],
  ]) {
    test(`a test not on the list that ${what} blocks as before, a quarantined failure beside it or not`, async () => {
      assert.notEqual((await run([], { env: { HELD_FAIL: fail } })).status, 0);
      const r = await run([SHAKY], { env: { HELD_FAIL: `shaky,${fail}` } });
      assert.notEqual(r.status, 0, r.out);
      assert.equal(r.rows[0].failed, 1);
      assert.equal((await run([SHAKY], { env: { HELD_FAIL: 'shaky' } })).status, 0);
    });
  }

  test('the same title on another engine blocks', async () => {
    assert.notEqual((await run([SHAKY], { project: 'webkit', env: { HELD_FAIL: 'shaky' } })).status, 0);
  });

  test('a setup that fails is red in the blocking run; in the other it is a row with no run', async () => {
    assert.notEqual((await run([SHAKY], { env: { HELD_SETUP_FAILS: '1' } })).status, 0);
    const r = await run([SHAKY], { env: { HELD_SETUP_FAILS: '2' } });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.rows[0].runs, 0);
    assert.match(r.rows[0].error, /ended 1 without it/);
  });

  test('one that did not run is a row that says so', async () => {
    const r = await run([SHAKY], { env: { HELD_SKIP: '1' } });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.rows[0].runs, 0);
    assert.match(r.rows[0].error, /ended 0 without it/);
  });

  test('their run killed outright stops nobody, and is a row that says so', async () => {
    const r = await run([SHAKY], { env: { HELD_DIES: '1' } });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.rows[0].runs, 0);
    assert.match(r.rows[0].error, /without it/);
    assert.equal(r.results.stats.expected, 4);
  });

  test('a report cut off is red in the blocking run; in the other it is a row with no run', async () => {
    assert.notEqual((await run([SHAKY], { env: { HELD_CUT: '1' } })).status, 0);
    const r = await run([SHAKY], { env: { HELD_CUT: '2' } });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.rows[0].runs, 0);
    assert.match(r.rows[0].error, /without it/);
  });

  test('nothing in the environment says what is quarantined', () => {
    assert.doesNotMatch(readFileSync(join(TESTS, 'lib/deal.mjs'), 'utf8'), /process\s*(\.|\?\.|\[)\s*['"]?env|node:process/);
  });

  test('a test tagged @security is not let off, whatever the list says', async () => {
    const r = await run(['runtime › chromium › held.spec.ts › the cover › guard']);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /@security is never quarantined.*the cover › guard.*remove the entry/);
    assert.doesNotMatch(r.out, /^Running/m);
  });

  test('an entry whose test was renamed fails the run, and not one that asks for some tests of the file', async () => {
    const r = await run([`${SHAKY} once`]);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /renamed or deleted: change or remove the entry/);
    assert.equal((await run([SHAKY], { args: ['--grep=steady'] })).status, 0);
  });

  test('a missing list fails the run', async () => {
    assert.notEqual((await run(null)).status, 0);
  });

  test('split, each quarantined test runs in one part, and the parts run every other test once', async () => {
    const parts = await Promise.all([1, 2, 3].map((k) => run([SHAKY], { part: `${k}/3`, env: { HELD_FAIL: 'shaky' } })));
    assert.deepEqual(parts.map((p) => p.status), [0, 0, 0]);
    assert.equal(parts.flatMap((p) => p.rows ?? []).length, 1);
    assert.equal(parts.reduce((a, p) => a + (p.results?.stats.expected ?? 0), 0), 4);
  });
});
