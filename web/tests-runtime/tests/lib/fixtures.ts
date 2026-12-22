// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A context a spec makes itself takes the terminal hook with hookContext.
// Every test fails if a page logged NotSettled: the release build the harness
// serves only logs it, where a development build throws.

import { test as base, expect, type BrowserContext } from '@playwright/test';
import { RENDERER, ROWS, hookContext, type Renderer } from './term-hook.ts';

export const NOT_SETTLED = 'NotSettled';

// A spec of one renderer's paths sets termRenderer with test.use, and termRows to have the row
// stream drawn.
export const test = base.extend<{ termRenderer: Renderer; termRows: boolean; settled: (c: BrowserContext) => void }>({
  termRenderer: [RENDERER, { option: true }],
  termRows: [ROWS, { option: true }],
  settled: [
    async ({ browser }, use) => {
      const seen: string[] = [];
      const watch = (c: BrowserContext) =>
        c.on('console', (m) => {
          if (m.type() === 'error' && m.text().includes(NOT_SETTLED)) seen.push(m.text());
        });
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
  context: async ({ context, termRenderer, termRows, settled }, use) => {
    await hookContext(context, termRenderer, termRows);
    settled(context);
    await use(context);
  },
});

export { expect };
