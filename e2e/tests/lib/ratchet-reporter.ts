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

// Enforces e2e/known-failing.txt. The run passes only if exactly the listed
// tests fail. Playwright itself fails the run on an unlisted failure and on a
// listed test that passes (fixtures.ts marks listed tests expected-to-fail);
// this reporter says why, in words an author can act on, and adds two checks
// Playwright cannot make:
//
// - a listed test must fail on a `[secure]` assertion. Failing anywhere else
//   (a timeout, a broken precondition) is a failure for another reason;
// - every entry must name a test that exists in the projects that ran.

import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult } from '@playwright/test/reporter';
import { KNOWN_FAILING_PATH, SECURE, loadKnownFailing, testKey, type KnownFailing } from './ratchet.ts';

const LIST = 'e2e/known-failing.txt';

function keyOf(test: TestCase): string {
  // titlePath(): ['', project, file, ...describes, title]
  const project = test.parent.project()?.name ?? '';
  return testKey(project, test.titlePath().slice(3));
}

export default class RatchetReporter implements Reporter {
  private readonly known: Map<string, KnownFailing> = loadKnownFailing();
  private readonly problems: string[] = [];
  private readonly expectedFailures: string[] = [];
  // Failed attempts of unlisted tests; at the end only those whose final
  // outcome is a failure count (CI retries once: lib/retry-reporter.ts).
  private readonly unexpected: TestCase[] = [];

  printsToStdio(): boolean {
    return true;
  }

  onBegin(_config: FullConfig, suite: Suite): void {
    const projectsRun = new Set(suite.suites.map((s) => s.project()?.name ?? ''));
    const keys = new Set(suite.allTests().map(keyOf));
    const filtered = process.argv.some((a) => a === '-g' || a.startsWith('--grep') || a.startsWith('--last-failed'));
    if (filtered) return;
    for (const entry of this.known.values()) {
      const project = entry.key.split(' › ')[0] ?? '';
      if (projectsRun.has(project) && !keys.has(entry.key)) {
        this.problems.push(
          `STALE ENTRY (${LIST}:${entry.line}): "${entry.key}" names no test. ` +
            `Rename it to match the test, or remove it.`,
        );
      }
    }
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const key = keyOf(test);
    const entry = this.known.get(key);
    const failed = result.status === 'failed' || result.status === 'timedOut' || result.status === 'interrupted';
    if (entry === undefined) {
      if (failed && !this.unexpected.includes(test)) this.unexpected.push(test);
      return;
    }
    if (result.status === 'passed') {
      this.problems.push(
        `NOW PASSES: "${key}" is listed in ${LIST}:${entry.line} (ADR-0001 ${entry.defect}) but passed. ` +
          `If the defect is fixed, remove that line from ${LIST} in the same change.`,
      );
      return;
    }
    if (failed) {
      const messages = result.errors.map((e) => e.message ?? e.value ?? '').join('\n');
      if (messages.includes(SECURE)) {
        this.expectedFailures.push(`${entry.defect}  ${key}`);
      } else {
        const first = (messages.split('\n').find((l) => l.trim() !== '') ?? result.status).trim();
        this.problems.push(
          `FAILED FOR ANOTHER REASON: "${key}" (${LIST}:${entry.line}, ADR-0001 ${entry.defect}) is expected to ` +
            `fail on a ${SECURE} assertion, but failed with: ${first.slice(0, 300)}`,
        );
      }
    }
  }

  async onEnd(result: FullResult): Promise<{ status?: FullResult['status'] } | undefined> {
    const unexpected = this.unexpected.filter((t) => t.outcome() === 'unexpected').map(keyOf);
    const out: string[] = ['', `── known-failing ratchet (${KNOWN_FAILING_PATH}) ──`];
    out.push(`expected failures (listed, failed on a ${SECURE} assertion): ${this.expectedFailures.length}`);
    for (const f of this.expectedFailures) out.push(`  ✓ ${f}`);
    if (unexpected.length > 0) {
      out.push(`UNLISTED FAILURES: ${unexpected.length} -- a test that is not in ${LIST} failed:`);
      for (const k of unexpected) out.push(`  ✗ ${k}`);
    }
    for (const p of this.problems) out.push(`  ✗ ${p}`);
    const ok = this.problems.length === 0 && unexpected.length === 0 && result.status === 'passed';
    out.push(ok ? 'RATCHET OK: exactly the listed tests failed.' : 'RATCHET FAILED.');
    process.stdout.write(out.join('\n') + '\n');
    if (this.problems.length > 0) return { status: 'failed' };
    return undefined;
  }
}
