// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-push. Chromium has no
// push for a page without a service worker, so what Safari gives is stood in for: enough for
// the switch to show, and nothing is subscribed.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, go, setHooks, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });

const OUT = './results/screens/preview';

// Settings has the notifications only with the Agent view on.
async function settings(page: Page): Promise<void> {
  await signIn(page);
  await setHooks(page, ['agent-view']);
  // Loaded anew: the page learns of the Agent view as it starts.
  await page.goto(`${D}/settings/notifications`);
}

async function shots(page: Page, name: string) {
  for (const [size, vp] of [
    ['desktop', { width: 1440, height: 900 }],
    ['phone', { width: 390, height: 844 }],
  ] as const) {
    await page.setViewportSize(vp);
    await go(page, '/settings/notifications');
    const section = page.getByRole('main').getByRole('region', { name: 'Notifications', exact: true }).last();
    await expect(section).toBeVisible();
    await section.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/push-${name}-${size}.png` });
  }
}

test('Settings: the push switch where the browser has push', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'pushManager', {
      value: { getSubscription: () => Promise.resolve(null), subscribe: () => Promise.reject(new Error('a stand-in')) },
    });
  });
  await settings(page);
  await expect(page.getByRole('switch', { name: 'Push notifications' })).toBeVisible();
  await shots(page, 'switch');
});

test('Settings: an iPhone in Safari, where push needs the Home Screen', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: false });
  });
  await settings(page);
  await expect(page.getByText('add Lem to the Home Screen')).toBeVisible();
  await shots(page, 'safari');
});
