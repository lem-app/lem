// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-browsers. Three browsers
// of one account linked as a person links them; then Settings, the notice another browser shows
// at its next load, the confirm that names a browser, each machine's answer to the removal (one
// withheld), the removal still unconfirmed in Settings, and a removed browser.

import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { BETA, addBrowser as add, browserAs, pinOwnMachines } from '../lib/browsers.ts';
import { D, go, setGlobalHooks, signIn } from '../lib/rt.ts';

test.skip(process.env.RT_SCREENS !== '1', 'screenshots only: RT_SCREENS=1');
test.describe.configure({ timeout: 240_000 });
// Browsers that hold nothing yet, so each can join the first one's roster.
test.use({ pinned: false });

const OUT = './results/screens/preview';
const WIDTHS = [320, 1280] as const;

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function shot(page: Page, name: string, show?: Locator) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 860 });
    if (show !== undefined) await show.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: `${OUT}/browsers-${name}-${width}.png` });
  }
}

test('Browsers: Settings, a new browser at the next load, the confirm, a removed browser', async ({ page, browser }) => {
  await pinOwnMachines(page);
  await signIn(page, 'u1', '/settings');
  const machine = 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA';
  const phone = await browserAs(browser, IPHONE);
  await add(page, phone, machine);
  const mac = await browserAs(browser, MAC);
  await add(page, mac, machine);

  await go(page, '/settings');
  const list = page.getByRole('list', { name: 'Browsers' });
  await expect(list.getByRole('listitem')).toHaveCount(3);
  await shot(page, 'settings', list);

  // The phone, added before the Mac: at its next load it is told.
  await phone.goto(`${D}/machines`);
  const notice = phone.getByRole('status', { name: 'Browser added' });
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await shot(phone, 'notice');

  await notice.getByRole('button', { name: 'Remove' }).click();
  await expect(phone.getByRole('alertdialog')).toBeVisible();
  await shot(phone, 'confirm');
  await setGlobalHooks([`roster-withhold:${BETA}`]);
  try {
    const dialog = phone.getByRole('alertdialog');
    await dialog.getByRole('button', { name: /^Remove / }).click();
    await expect(dialog.getByText('Not reached yet', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByText('Confirmed', { exact: true })).toBeVisible();
    await shot(phone, 'removal-machines');
    await dialog.getByRole('button', { name: 'Done' }).click();
    await go(phone, '/settings');
    const pending = phone.getByTestId('removal-pending');
    await expect(pending).toBeVisible({ timeout: 30_000 });
    await shot(phone, 'removal-pending', pending);
  } finally {
    await setGlobalHooks([]);
  }

  // The Mac, removed: at its next load it says so.
  await mac.goto(`${D}/machines`);
  await expect(mac.getByTestId('roster-state')).toBeVisible({ timeout: 30_000 });
  await shot(mac, 'removed');

  await page.reload();
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await list.getByRole('button', { name: 'Forget' }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await shot(page, 'forget');
});
