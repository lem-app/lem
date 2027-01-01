// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A context a spec makes itself takes the terminal hook with hookContext.
// Every test fails if a page logged NotSettled: the release build the harness
// serves only logs it, where a development build throws.

import { test as base, expect, type BrowserContext, type LaunchOptions, type PlaywrightWorkerOptions } from '@playwright/test';
import { commitsNavigations } from './committed.ts';
import { SUFFIX } from './rt.ts';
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
  context: async ({ context, browserName, termRenderer, settled }, use) => {
    await hookContext(context, termRenderer);
    // In a box whose only network is the loopback, WebKit says that it is offline.
    if (browserName === 'webkit')
      await context.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: true, configurable: true }));
    settled(context);
    await use(context);
  },
});

/** For test.use: on Chromium, frames in processes of their own, as where they are on another site than
 *  the dashboard's. The pointer is handed to them another way then. */
export const framesApart = {
  launchOptions: async (
    { launchOptions, browserName }: Pick<PlaywrightWorkerOptions, 'launchOptions' | 'browserName'>,
    use: (o: LaunchOptions) => Promise<void>,
  ) => {
    if (browserName !== 'chromium') return use(launchOptions);
    await use({ ...launchOptions, args: [...(launchOptions.args ?? []), `--isolate-origins=https://[*.]${SUFFIX}`] });
  },
};

export { expect };
