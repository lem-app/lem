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

test('two pages of one browser operate at once: every counter taken once, one after the other, counted from where the machine was', async ({ page }) => {
  await signIn(page);
  const other = await page.context().newPage();
  await other.goto(page.url());
  // Asking for the machine's secret takes a counter from the same count as operations.
  const taken = async () => {
    const s = await cpState();
    const m = RES.a1.machine;
    return [...s.operations.filter((o) => o.machine === m), ...s.secrets.filter((o) => o.machine === m)].map((o) => o.ctr);
  };
  const ops = async () => (await cpState()).operations.filter((o) => o.machine === RES.a1.machine).length;
  const before = await taken();
  const opsBefore = await ops();
  const one = await renameReady(page, RES.a1, 'first at once');
  const two = await renameReady(other, RES.a2, 'second at once');
  await Promise.all([one.save.click(), two.save.click()]);
  await Promise.all([expect(one.dialog).toBeHidden(), expect(two.dialog).toBeHidden()]);
  expect(await ops()).toBe(opsBefore + 2);
  const last = before.length === 0 ? 0 : Math.max(...before);
  const fresh = (await taken()).filter((c) => c > last).sort((a, b) => a - b);
  expect(fresh).toEqual(fresh.map((_, i) => last + 1 + i));
  // Small numbers: a count, not a time.
  expect(Math.max(...fresh)).toBeLessThan(1_000_000);
  await other.close();
});
