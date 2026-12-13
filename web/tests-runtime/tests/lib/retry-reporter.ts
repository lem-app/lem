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

// Keeps CI's one retry (playwright.config.ts: retries 1 when CI is set)
// visible: a test that passed only on its retry is listed at the end of the
// output (lines starting `RETRIED:`), and in results/retried.txt, which the
// workflows put in the job summary. Kept identical in e2e/tests/lib and
// web/tests-runtime/tests/lib.

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';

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

  onEnd(): void {
    const out: string[] = [];
    if (this.retried.length > 0) {
      out.push('', `── passed only on retry: ${this.retried.length} (flaky; look at it) ──`);
      for (const r of this.retried) out.push(`RETRIED: ${r}`);
    }
    if (out.length > 0) process.stdout.write(out.join('\n') + '\n');
    const lines = this.retried.map((r) => `passed only on retry: ${r}`);
    if (lines.length > 0) {
      try {
        mkdirSync(fileURLToPath(new URL('../results', import.meta.url)), { recursive: true });
        writeFileSync(OUT, lines.join('\n') + '\n');
      } catch (e) {
        process.stdout.write(`retry-reporter: cannot write ${OUT}: ${String(e)}\n`);
      }
    }
  }
}
