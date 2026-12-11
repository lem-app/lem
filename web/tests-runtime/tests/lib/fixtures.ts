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

// The `test` every spec imports: Playwright's, with the terminal hook
// (term-hook.ts) in every context, so a spec reads a terminal frame's
// screen the same way under either of xterm's renderers. A context a spec
// makes itself (browser.newContext) takes it with hookContext.
//
// Every test also fails if a page logged NotSettled: normalise's second
// pass changed a layout (ADR-0015 §4.4). A development build throws it; the
// release build the harness serves only logs it, so the harness is where a
// layout edit meets it in a browser (review of #302, S3-7).

import { test as base, expect, type BrowserContext } from '@playwright/test';
import { RENDERER, hookContext, type Renderer } from './term-hook.ts';

/** What the dashboard logs when normalise does not settle (layout/normalise.ts). */
export const NOT_SETTLED = 'NotSettled';

// termRenderer: the hook's renderer for the test's context (RT_TERM_RENDERER
// by default; a spec of one renderer's paths sets it with test.use).
// settled: watches a context's pages for NotSettled; on by itself for the
// test's context and every context made with browser.newContext.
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
      expect(seen, 'normalise did not settle in a page (NotSettled, ADR-0015 §4.4)').toEqual([]);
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
