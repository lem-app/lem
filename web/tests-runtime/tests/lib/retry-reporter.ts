// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A retry only tells a flake from a steady failure: a test that passed only
// on its retry still fails the run, unless LEM_RETRIED_PASS is `report` (the
// merge queue and main, where a flake would stall everyone behind it).
// results/retried.json has the rows of scripts/flake-report.sh's --json, with
// what the first attempt failed with. Its trace, screenshots and page are kept
// in results/retried/<n>: a run that passes keeps nothing else, and a flake
// seen once cannot be explained later from its name.
// A navigation the harness asked for a second time inside a test that passed (ASKED_AGAIN) has a row there
// too, so that it is watched as a flake is; the run does not fail for it.
// Kept identical in e2e/tests/lib and web/tests-runtime/tests/lib.

import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';

const DIR = fileURLToPath(new URL('../results', import.meta.url));
const OUT = fileURLToPath(new URL('../results/retried.txt', import.meta.url));
const ROWS = fileURLToPath(new URL('../results/retried.json', import.meta.url));
const KEPT = fileURLToPath(new URL('../results/retried', import.meta.url));

/** The type of the annotation a test leaves for each such navigation. */
export const ASKED_AGAIN = 'asked again';

const MAX_ERROR = 4000;
const MAX_FILE = 50 * 1024 * 1024;

// Any other value, unset or empty included, is the strict rule.
const REPORT_ONLY = process.env.LEM_RETRIED_PASS === 'report';

interface Row {
  test: string;
  engine: string;
  runs: number;
  passed_on_retry: number;
  failed: number;
  failures: number;
  first_error: string;
  kept: string[];
}

interface First {
  line: string;
  error: string;
  files: string[];
}

function keyOf(test: TestCase): string {
  // titlePath(): ['', project, file, ...describes, title]
  return test.titlePath().slice(1).join(' › ');
}

function firstOf(result: TestResult): First {
  const messages = result.errors.map((e) => e.message ?? e.value ?? '').join('\n');
  // It goes to text files and the job summary, so no ANSI colours.
  const plain = messages.replace(/\u001b\[[0-9;]*m/g, '').trim();
  return {
    line: (plain.split('\n')[0] || result.status).trim().slice(0, 300),
    error: (plain || result.status).slice(0, MAX_ERROR),
    files: result.attachments.flatMap((a) => (a.path === undefined ? [] : [a.path])),
  };
}

// The names of the files kept. One that cannot be is said and does not fail the run: the record
// names the test without it.
function keep(files: string[], n: number): string[] {
  const dir = join(KEPT, String(n));
  const kept: string[] = [];
  for (const f of files) {
    try {
      if (statSync(f).size > MAX_FILE) throw new Error(`over ${MAX_FILE} bytes`);
      mkdirSync(dir, { recursive: true });
      copyFileSync(f, join(dir, basename(f)));
      kept.push(`retried/${n}/${basename(f)}`);
    } catch (e) {
      process.stdout.write(`retry-reporter: not kept: ${f}: ${String(e)}\n`);
    }
  }
  return kept;
}

export default class RetryReporter implements Reporter {
  private readonly firstFailure = new Map<string, First>();
  private readonly retried: string[] = [];
  private readonly again: string[] = [];
  private readonly rows: Row[] = [];

  printsToStdio(): boolean {
    return true;
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status === test.expectedStatus || result.status === 'skipped' || result.status === 'interrupted') {
      const again = result.annotations.filter((a) => a.type === ASKED_AGAIN).map((a) => a.description ?? '');
      if (result.status === 'passed' && (result.retry > 0 || again.length > 0)) {
        const first = this.firstFailure.get(test.id) ?? { line: 'failed', error: again.join('\n') || 'failed', files: [] };
        if (result.retry > 0) this.retried.push(`${keyOf(test)} (attempt 1: ${first.line})`);
        else this.again.push(`${keyOf(test)} (${again.join('; ')})`);
        // As flake-report.sh names a test: the file, its describes, its title.
        const [, engine = '', ...rest] = test.titlePath();
        this.rows.push({
          test: rest.join(' › '),
          engine,
          runs: 1,
          passed_on_retry: result.retry > 0 ? 1 : 0,
          failed: 0,
          failures: result.retry > 0 ? 1 : 0,
          first_error: first.error,
          kept: keep(first.files, this.rows.length + 1),
        });
      }
      return;
    }
    if (!this.firstFailure.has(test.id)) this.firstFailure.set(test.id, firstOf(result));
  }

  async onEnd(): Promise<{ status?: FullResult['status'] } | undefined> {
    if (this.rows.length === 0) return undefined;
    const lines = this.retried.map((r) => `PASSED ONLY ON RETRY: ${r}`);
    const verdict = REPORT_ONLY ? 'reported, the run does not fail for it (the merge queue, main)' : 'the run fails';
    if (lines.length > 0) process.stdout.write(['', `── ${lines.length} test(s) passed only on retry: ${verdict} ──`, ...lines].join('\n') + '\n');
    for (const a of this.again) process.stdout.write(`NAVIGATION ASKED AGAIN: ${a}\n`);
    try {
      mkdirSync(DIR, { recursive: true });
      if (lines.length > 0) writeFileSync(OUT, lines.join('\n') + '\n');
      writeFileSync(ROWS, JSON.stringify(this.rows, null, 1) + '\n');
    } catch (e) {
      process.stdout.write(`retry-reporter: cannot write ${OUT}: ${String(e)}\n`);
      // The record is what makes a lenient run's flake listed: without it, fail.
      return { status: 'failed' };
    }
    if (this.retried.length === 0) return undefined;
    // Leaves the run's own status: a test that failed every attempt still fails it.
    return REPORT_ONLY ? undefined : { status: 'failed' };
  }
}
