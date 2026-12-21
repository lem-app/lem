// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Screenshots for design review, not a test: scripts/preview.sh screens-browsers. Three browsers
// of one account linked as a person links them; then Settings, the notice another browser shows
// at its next load, the confirm that names a browser, and a removed browser.

import type { Browser, Locator, Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, cpState, go, signIn } from '../lib/rt.ts';
import { hookContext } from '../lib/term-hook.ts';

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

async function browserAs(browser: Browser, userAgent: string): Promise<Page> {
  const c = await browser.newContext({ userAgent, ignoreHTTPSErrors: true });
  await hookContext(c);
  const p = await c.newPage();
  await signIn(p);
  return p;
}

// The trusted page adds the joining one, as Settings' Add browser and a machine's Use another
// browser do.
async function add(trusted: Page, joining: Page, machine: string) {
  await go(trusted, '/settings');
  await trusted.getByRole('button', { name: 'Add browser' }).click();
  const dialog = trusted.getByRole('dialog', { name: 'Add browser' });
  const link = dialog.getByText(/^lem1_/);
  await expect(link).toBeVisible();
  const token = ((await link.textContent()) ?? '').trim();
  await go(joining, `/machines/${machine}`);
  await joining.getByRole('button', { name: 'Use another browser' }).first().click();
  const join = joining.getByRole('dialog', { name: 'Use another browser' });
  await join.getByLabel('Link').fill(token);
  await join.getByRole('button', { name: 'Add this browser' }).click();
  await expect(dialog.getByTestId('new-browser')).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Add browser' }).click();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(join).toHaveCount(0, { timeout: 30_000 });
}

test('Browsers: Settings, a new browser at the next load, the confirm, a removed browser', async ({ page, browser }) => {
  await signIn(page, 'u1', '/settings');
  const machine = Object.keys((await cpState()).machine_keys)[0] ?? '';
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
  await phone.getByRole('alertdialog').getByRole('button', { name: /^Remove / }).click();
  await expect(phone.getByRole('alertdialog')).toHaveCount(0);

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
