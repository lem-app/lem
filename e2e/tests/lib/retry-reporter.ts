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

// A retry only tells a flake from a steady failure: a test that passed only
// on its retry still fails the run, unless LEM_RETRIED_PASS is `report` (the
// merge queue and main, where a flake would stall everyone behind it).
// results/retried.json has the rows of scripts/flake-report.sh's --json.
// Kept identical in e2e/tests/lib and web/tests-runtime/tests/lib.

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';

const DIR = fileURLToPath(new URL('../results', import.meta.url));
const OUT = fileURLToPath(new URL('../results/retried.txt', import.meta.url));
const ROWS = fileURLToPath(new URL('../results/retried.json', import.meta.url));

// Any other value, unset or empty included, is the strict rule.
const REPORT_ONLY = process.env.LEM_RETRIED_PASS === 'report';

interface Row {
  test: string;
  engine: string;
  runs: number;
  passed_on_retry: number;
  failed: number;
  failures: number;
}

function keyOf(test: TestCase): string {
  // titlePath(): ['', project, file, ...describes, title]
  return test.titlePath().slice(1).join(' › ');
}

function firstLine(result: TestResult): string {
  const messages = result.errors.map((e) => e.message ?? e.value ?? '').join('\n');
  // The line goes to a text file and the job summary, so no ANSI colours.
  const plain = messages.replace(/\u001b\[[0-9;]*m/g, '');
  return (plain.split('\n').find((l) => l.trim() !== '') ?? result.status).trim().slice(0, 300);
}

export default class RetryReporter implements Reporter {
  private readonly firstFailure = new Map<string, string>();
  private readonly retried: string[] = [];
  private readonly rows: Row[] = [];

  printsToStdio(): boolean {
    return true;
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status === test.expectedStatus || result.status === 'skipped' || result.status === 'interrupted') {
      if (result.status === 'passed' && result.retry > 0) {
        this.retried.push(`${keyOf(test)} (attempt 1: ${this.firstFailure.get(test.id) ?? 'failed'})`);
        // As flake-report.sh names a test: the file, its describes, its title.
        const [, engine = '', ...rest] = test.titlePath();
        this.rows.push({ test: rest.join(' › '), engine, runs: 1, passed_on_retry: 1, failed: 0, failures: 1 });
      }
      return;
    }
    if (!this.firstFailure.has(test.id)) this.firstFailure.set(test.id, firstLine(result));
  }

  async onEnd(): Promise<{ status?: FullResult['status'] } | undefined> {
    if (this.retried.length === 0) return undefined;
    const lines = this.retried.map((r) => `PASSED ONLY ON RETRY: ${r}`);
    const verdict = REPORT_ONLY ? 'reported, the run does not fail for it (the merge queue, main)' : 'the run fails';
    process.stdout.write(['', `── ${lines.length} test(s) passed only on retry: ${verdict} ──`, ...lines].join('\n') + '\n');
    try {
      mkdirSync(DIR, { recursive: true });
      writeFileSync(OUT, lines.join('\n') + '\n');
      writeFileSync(ROWS, JSON.stringify(this.rows, null, 1) + '\n');
    } catch (e) {
      process.stdout.write(`retry-reporter: cannot write ${OUT}: ${String(e)}\n`);
      // The record is what makes a lenient run's flake listed: without it, fail.
      return { status: 'failed' };
    }
    // Leaves the run's own status: a test that failed every attempt still fails it.
    return REPORT_ONLY ? undefined : { status: 'failed' };
  }
}
