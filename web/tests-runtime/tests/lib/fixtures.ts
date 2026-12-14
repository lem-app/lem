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

// A context a spec makes itself takes the terminal hook with hookContext.
// Every test fails if a page logged NotSettled: the release build the harness
// serves only logs it, where a development build throws.

import { test as base, expect, type BrowserContext } from '@playwright/test';
import { RENDERER, hookContext, type Renderer } from './term-hook.ts';

export const NOT_SETTLED = 'NotSettled';

// A spec of one renderer's paths sets termRenderer with test.use.
export const test = base.extend<{ termRenderer: Renderer; settled: (c: BrowserContext) => void }>({
  termRenderer: [RENDERER, { option: true }],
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
  context: async ({ context, termRenderer, settled }, use) => {
    await hookContext(context, termRenderer);
    settled(context);
    await use(context);
  },
});

export { expect };
