// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The `test` every spec imports. A test listed in e2e/known-failing.txt is
// marked expected-to-fail, so Playwright fails the run if it passes; the
// ratchet reporter adds the message and the checks Playwright cannot make
// (see ratchet-reporter.ts). Every page's errors go to the test's output,
// and every context has the terminal hook (term-hook.ts).

import { test as base, expect } from '@playwright/test';
import { loadKnownFailing, testKey } from './ratchet.ts';
import { hookContext } from './term-hook.ts';

const known = loadKnownFailing();

export const test = base.extend<{ ratchet: void }>({
  ratchet: [
    async ({}, use, testInfo) => {
      const entry = known.get(testKey(testInfo.project.name, testInfo.titlePath.slice(1)));
      if (entry !== undefined) {
        testInfo.annotations.push({ type: 'known-failing', description: entry.defect });
        testInfo.fail();
      }
      await use();
    },
    { auto: true },
  ],
  // The terminal hook (term-hook.ts) in every context: the specs read a
  // terminal's screen the same way under either of xterm's renderers.
  context: async ({ context }, use) => {
    await hookContext(context);
    await use(context);
  },
  page: async ({ page }, use) => {
    page.on('pageerror', (e) => console.log(`[pageerror] ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') console.log(`[console error] ${m.location().url}: ${m.text()}`);
    });
    await use(page);
  },
});

export { expect };
