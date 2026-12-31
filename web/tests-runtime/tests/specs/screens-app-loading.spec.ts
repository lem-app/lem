// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-app-loading.

import { expect, test } from '../lib/fixtures.ts';
import { RES, open, setGlobalHooks, signIn, workspace } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');

test.afterEach(() => setGlobalHooks([]));

for (const [name, width, height] of [['phone', 390, 844], ['desktop', 1280, 800]] as const)
  for (const colorScheme of ['light', 'dark'] as const)
    test(`an app loading, ${name}, ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      const shot = (state: string) => page.screenshot({ path: `./results/screens/app-loading-${state}-${name}-${colorScheme}.png` });
      await signIn(page);
      await setGlobalHooks(['sw-late-claim']);
      let go = () => {};
      const held = new Promise<void>((r) => (go = r));
      await page.route('**/v1/connections', async (route) => {
        await held;
        await route.continue();
      });
      await open(page, RES.a1, { expectOpen: false });
      const says = (words: string) => expect(workspace(page).getByText(words)).toBeVisible();
      await says(`Connecting to ${RES.a1.label}`);
      await shot('1-connecting');
      go();
      await says(`Loading ${RES.a1.label}…`);
      await shot('2-loading');
      await expect(workspace(page).getByTestId('app-loading')).toBeHidden({ timeout: 20_000 });
      await shot('3-loaded');
    });
