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

// CI retries a failed test once (playwright.config.ts: retries 1 when CI is
// set), so the output tells a flake from a steady failure. A retry never
// turns a failure into a pass: a test that passed only on its retry fails
// the run. Each one is named at the end of the output (lines starting
// `PASSED ONLY ON RETRY:`) and in results/retried.txt, which the workflows
// put in the job summary. Kept identical in e2e/tests/lib and
// web/tests-runtime/tests/lib.

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';

const OUT = fileURLToPath(new URL('../results/retried.txt', import.meta.url));

function keyOf(test: TestCase): string {
  // titlePath(): ['', project, file, ...describes, title]
  return test.titlePath().slice(1).join(' › ');
}

function firstLine(result: TestResult): string {
  const messages = result.errors.map((e) => e.message ?? e.value ?? '').join('\n');
  // Strip ANSI colours: the line goes to a text file and the job summary.
  const plain = messages.replace(/\u001b\[[0-9;]*m/g, '');
  return (plain.split('\n').find((l) => l.trim() !== '') ?? result.status).trim().slice(0, 300);
}

export default class RetryReporter implements Reporter {
  private readonly firstFailure = new Map<string, string>();
  private readonly retried: string[] = [];

  printsToStdio(): boolean {
    return true;
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status === test.expectedStatus || result.status === 'skipped' || result.status === 'interrupted') {
      if (result.status === 'passed' && result.retry > 0) {
        this.retried.push(`${keyOf(test)} (attempt 1: ${this.firstFailure.get(test.id) ?? 'failed'})`);
      }
      return;
    }
    if (!this.firstFailure.has(test.id)) this.firstFailure.set(test.id, firstLine(result));
  }

  async onEnd(): Promise<{ status?: FullResult['status'] } | undefined> {
    if (this.retried.length === 0) return undefined;
    const lines = this.retried.map((r) => `PASSED ONLY ON RETRY: ${r}`);
    process.stdout.write(['', `── ${lines.length} test(s) passed only on retry: the run fails ──`, ...lines].join('\n') + '\n');
    try {
      mkdirSync(fileURLToPath(new URL('../results', import.meta.url)), { recursive: true });
      writeFileSync(OUT, lines.join('\n') + '\n');
    } catch (e) {
      process.stdout.write(`retry-reporter: cannot write ${OUT}: ${String(e)}\n`);
    }
    return { status: 'failed' };
  }
}
