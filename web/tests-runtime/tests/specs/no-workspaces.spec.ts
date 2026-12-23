// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, accountItem, closePane, open, paneItem, phoneMore, signIn, tab, workspace } from '../lib/rt.ts';

const entries = (page: Page) => page.locator('[data-ws-entry]');
const make = (page: Page) => workspace(page).getByRole('button', { name: 'New workspace' });
const empty = (page: Page) => workspace(page).getByTestId('empty-pane');
const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });

async function storedCount(page: Page): Promise<number | undefined> {
  const all = (await (await page.request.get(`${D}/__rt/workspaces`)).json()) as Record<string, { state: { workspaces?: unknown[] } }>;
  return all.u1?.state.workspaces?.length;
}

async function none(page: Page): Promise<void> {
  await expect(make(page)).toBeVisible();
  await expect(page).toHaveURL(`${D}/workspaces`);
  await expect(page.locator('iframe')).toHaveCount(0);
}

test('the last workspace closed leaves none, kept over a reload; one is made again by the button and by opening', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await open(page, RES.termA);
  await expect.poll(() => storedCount(page)).toBe(1);
  // With no pane there is no pane header, whose Exit focus is the way out of it.
  await (await accountItem(page, 'Focus')).click();
  await expect(nav(page)).toBeHidden();
  await closePane(page, RES.termA);
  await none(page);
  await expect(nav(page).getByRole('link', { name: 'Workspaces', exact: true })).toBeVisible();
  await expect.poll(() => storedCount(page)).toBe(0);

  await page.reload();
  await none(page);

  await make(page).click();
  await expect(empty(page)).toBeVisible();
  await workspace(page).getByRole('button', { name: 'Exit focus' }).click();
  await expect(entries(page)).toHaveCount(1);
  await workspace(page).getByRole('button', { name: 'Close pane' }).click();
  await none(page);
  await expect(entries(page)).toHaveCount(0);

  await open(page, RES.a1);
  await expect(entries(page)).toHaveCount(1);
  await entries(page).getByRole('button', { name: /^Workspace menu:/ }).click();
  await page.getByRole('menuitem', { name: 'Close workspace…' }).click();
  await page.getByTestId('close-workspace').getByRole('button', { name: 'Close workspace' }).click();
  await none(page);
  await expect.poll(() => storedCount(page)).toBe(0);
});

test('a phone with none has the page’s own bar and no pane’s, and is back in a pane once one is made', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, 'u1', '/workspaces');
  await none(page);
  await expect(nav(page).getByRole('link', { name: 'Home' })).toBeVisible();
  await make(page).click();
  await expect(empty(page)).toBeVisible();
  await expect(nav(page)).toBeHidden();
  await phoneMore(page).click();
  await page.getByRole('menuitem', { name: 'Close pane' }).click();
  await none(page);
  await open(page, RES.termA);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
  await expect(nav(page)).toBeHidden();
  await paneItem(page, RES.termA, 'Close pane');
  await none(page);
  await nav(page).getByRole('link', { name: 'Home' }).click();
  await expect(page).toHaveURL(`${D}/`);
});

test('the view is named Workspaces in search and on the phone’s one-row strip', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspaces');
  await none(page);
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox').fill('workspaces');
  await expect(page.getByRole('option', { name: /^Workspaces ?Page$/ })).toBeVisible();
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 320, height: 640 });
  const link = nav(page).getByRole('link', { name: 'Workspaces', exact: true });
  await expect(link).toBeInViewport({ ratio: 0.99 });
  const tops = await nav(page).getByRole('link').evaluateAll((all) => all.map((a) => a.getBoundingClientRect().top));
  expect(new Set(tops).size, 'the strip is one row').toBe(1);
  const { text, line } = await link.evaluate((a) => {
    const range = document.createRange();
    range.selectNodeContents(a);
    return { text: range.getBoundingClientRect().height, line: parseFloat(getComputedStyle(a).lineHeight) };
  });
  expect(text, 'its label is one line').toBeLessThan(2 * line);
});
