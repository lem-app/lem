// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A test listed in e2e/known-failing.txt is marked expected-to-fail, so the
// run fails once it starts passing.

import { test as base, expect } from '@playwright/test';
import { commitsNavigations } from './committed.ts';
import { leavesTheRelay } from './leave.ts';
import { ask } from './lem.ts';
import { loadKnownFailing, testKey } from './ratchet.ts';
import { hookContext } from './term-hook.ts';

const known = loadKnownFailing();

export const test = base.extend<{ ratchet: void; relay: void; navigations: void; shipped: void }>({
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
  relay: [async ({ browser }, use, testInfo) => leavesTheRelay(browser, testInfo, use), { auto: true }],
  navigations: [
    async ({ browser }, use) => {
      const make = browser.newContext.bind(browser);
      browser.newContext = async (o) => {
        const c = await make(o);
        commitsNavigations(c);
        return c;
      };
      try {
        await use();
      } finally {
        browser.newContext = make;
      }
    },
    { auto: true },
  ],
  // Each test of the lock lane meets the control plane that ships, and leaves it there.
  shipped: [
    async ({}, use, testInfo) => {
      const isAsked = testInfo.project.name === 'lock';
      if (isAsked) await ask('offers shipped');
      await use();
      if (isAsked) await ask('offers shipped');
    },
    { auto: true },
  ],
  // Lets specs read a terminal's screen the same way under either xterm renderer.
  context: async ({ context }, use) => {
    await hookContext(context);
    context.on('weberror', (e) => console.log(`[pageerror] ${e.error().message}`));
    context.on('console', (m) => {
      if (m.type() === 'error') console.log(`[console error] ${m.location().url}: ${m.text()}`);
    });
    await use(context);
  },
});

export { expect };
