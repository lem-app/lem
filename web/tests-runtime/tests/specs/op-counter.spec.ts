// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A machine takes each operation counter of a browser key once. Two pages of one browser are one
// key and one counter store: operations sent from both at once must carry two counters, one after
// the other, and nothing of the browser's clock.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, cpState, go, signIn, type Res } from '../lib/rt.ts';

async function renameReady(page: Page, app: Res, to: string) {
  await go(page, `/machines/${app.machine}`);
  await page.getByRole('list', { name: 'Apps' }).getByRole('button', { name: `More: ${app.label}`, exact: true }).click();
  await page.getByRole('dialog', { name: app.label }).getByRole('button', { name: 'Rename', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename app' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill(to);
  const save = dialog.getByRole('button', { name: 'Save' });
  await expect(save).toBeEnabled();
  return { dialog, save };
}

test('two pages of one browser operate at once: two counters, one after the other, counted from where the machine was', async ({ page }) => {
  await signIn(page);
  const other = await page.context().newPage();
  await other.goto(page.url());
  const before = (await cpState()).operations.filter((o) => o.machine === RES.a1.machine).map((o) => o.ctr);
  const one = await renameReady(page, RES.a1, 'first at once');
  const two = await renameReady(other, RES.a2, 'second at once');
  await Promise.all([one.save.click(), two.save.click()]);
  await Promise.all([expect(one.dialog).toBeHidden(), expect(two.dialog).toBeHidden()]);
  const ctrs = (await cpState()).operations.filter((o) => o.machine === RES.a1.machine).map((o) => o.ctr);
  const fresh = ctrs.slice(before.length).sort((a, b) => a - b);
  const last = before.length === 0 ? 0 : Math.max(...before);
  expect(fresh).toEqual([last + 1, last + 2]);
  // Small numbers: a count, not a time.
  expect(Math.max(...fresh)).toBeLessThan(1_000_000);
  await other.close();
});
