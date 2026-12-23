// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, accountItem, closePane, cpState, open, paneItem, phoneMore, setHooks, signIn, tab, workspace } from '../lib/rt.ts';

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
  await expect
    .poll(() => link.evaluate((a) => {
      const strip = a.closest('nav');
      if (strip === null) return false;
      const end = strip.getBoundingClientRect().right - parseFloat(getComputedStyle(strip).paddingRight);
      return a.getBoundingClientRect().right <= end + 1;
    }), { message: 'its label is clear of the fade at the strip’s end' })
    .toBe(true);
  const tops = await nav(page).getByRole('link').evaluateAll((all) => all.map((a) => a.getBoundingClientRect().top));
  expect(new Set(tops).size, 'the strip is one row').toBe(1);
  const { text, line } = await link.evaluate((a) => {
    const range = document.createRange();
    range.selectNodeContents(a);
    return { text: range.getBoundingClientRect().height, line: parseFloat(getComputedStyle(a).lineHeight) };
  });
  expect(text, 'its label is one line').toBeLessThan(2 * line);
});

for (const where of ['phone', 'Focus view'] as const)
  test(`${where}: a first read on its way leaves the way out, and brings the stored layout`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await signIn(page);
    await open(page, RES.termA);
    await expect.poll(() => storedCount(page)).toBe(1);
    if (where === 'phone') await page.setViewportSize({ width: 390, height: 844 });
    else await (await accountItem(page, 'Focus')).click();
    await expect(nav(page)).toBeHidden();

    let answer = () => {};
    const held = new Promise<void>((done) => (answer = done));
    await page.route('**/v1/workspace', async (r) => {
      if (r.request().method() === 'GET') await held;
      await r.continue();
    });
    await page.goto(`${D}/workspaces`);
    await expect(workspace(page).getByText('Loading…')).toBeVisible();
    await expect(make(page)).toHaveCount(0);
    await nav(page).getByRole('link', { name: 'Home' }).click();
    await expect(page).toHaveURL(`${D}/`);
    await nav(page).getByRole('link', { name: /^Workspaces/ }).click();
    await expect(workspace(page).getByText('Loading…')).toBeVisible();
    answer();
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
    await expect(nav(page)).toBeHidden();
  });

for (const at of ['/workspaces', 'its own address'] as const)
  test(`a first read that failed, at ${at}: none is claimed or offered, nothing is written, and the stored layout shows once it is read`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await signIn(page);
    await open(page, RES.termA);
    await expect.poll(() => storedCount(page)).toBe(1);
    await expect(page).toHaveURL(/\/workspaces\/[^/]+\/[^/]+$/);
    const url = at === '/workspaces' ? `${D}${at}` : page.url();
    const writes = async () => (await cpState()).workspace_puts.filter((p) => p.user === 'u1').length;
    const before = await writes();
    await setHooks(page, ['workspace-503']);
    await page.goto(url);
    await expect(workspace(page).getByText('Failed to load.')).toBeVisible();
    await expect(page).toHaveURL(url);
    await expect(workspace(page).getByText('No workspaces')).toHaveCount(0);
    await expect(make(page)).toHaveCount(0);
    await setHooks(page, []);
    await workspace(page).getByRole('button', { name: 'Try again' }).click();
    await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
    await expect(entries(page)).toHaveCount(1);
    expect(await writes()).toBe(before);
  });
