// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A context a spec makes itself takes the terminal hook with hookContext.
// Every test fails if a page logged NotSettled: the release build the harness
// serves only logs it, where a development build throws.

import { test as base, expect, type BrowserContext } from '@playwright/test';
import { commitsNavigations } from './committed.ts';
import { RENDERER, hookContext, type Renderer } from './term-hook.ts';

export const NOT_SETTLED = 'NotSettled';

// A spec of one renderer's paths sets termRenderer with test.use.
export const test = base.extend<{ termRenderer: Renderer; settled: (c: BrowserContext) => void }>({
  termRenderer: [RENDERER, { option: true }],
  settled: [
    async ({ browser }, use) => {
      const seen: string[] = [];
      const watch = (c: BrowserContext) => {
        commitsNavigations(c);
        c.on('console', (m) => {
          if (m.type() === 'error' && m.text().includes(NOT_SETTLED)) seen.push(m.text());
        });
      };
      const make = browser.newContext.bind(browser);
      browser.newContext = async (o) => {
        const c = await make(o);
        watch(c);
        return c;
      };
      try {
        await use(watch);
      } finally {
        browser.newContext = make;
      }
      expect(seen, 'normalise did not settle in a page (NotSettled)').toEqual([]);
    },
    { auto: true },
  ],
  context: async ({ context, termRenderer, settled }, use) => {
    await hookContext(context, termRenderer);
    settled(context);
    await use(context);
  },
});

export { expect };
