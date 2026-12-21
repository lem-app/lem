// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A test listed in e2e/known-failing.txt is marked expected-to-fail, so the
// run fails once it starts passing.

import { test as base, expect } from '@playwright/test';
import { seedContext, seedNewContexts } from './device.ts';
import { loadKnownFailing, testKey } from './ratchet.ts';
import { hookContext } from './term-hook.ts';

const known = loadKnownFailing();

export const test = base.extend<{ ratchet: void; seedContexts: void }>({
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
  // Every context a test makes is the run's one browser of each person (lib/device.ts).
  seedContexts: [
    async ({ browser }, use) => {
      const undo = seedNewContexts(browser);
      try {
        await use();
      } finally {
        undo();
      }
    },
    { auto: true },
  ],
  // Lets specs read a terminal's screen the same way under either xterm renderer.
  context: async ({ context }, use) => {
    await seedContext(context);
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
