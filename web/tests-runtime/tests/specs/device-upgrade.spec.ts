// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A newer page of the dashboard upgrades this browser's device database while an older one holds
// it open. The older page lets go at once, so the upgrade is not blocked, and goes on working on
// the database as the newer page left it: it still asks the machine for its secret and operates.

import { expect, test } from '../lib/fixtures.ts';
import { RES, cpState, go, signIn } from '../lib/rt.ts';

test('an upgrade by a newer page is not blocked by this one, and this one operates after it', async ({ page }) => {
  await signIn(page);
  await go(page, `/machines/${RES.a1.machine}`);
  await expect(page.getByRole('list', { name: 'Apps' })).toBeVisible();
  const outcome = await page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const r = indexedDB.open('lem-device', 99);
        r.onupgradeneeded = () => r.result.createObjectStore('newer');
        r.onblocked = () => resolve('blocked');
        r.onsuccess = () => {
          r.result.close();
          resolve('upgraded');
        };
        r.onerror = () => resolve(`error ${r.error?.name ?? ''}`);
      }),
  );
  expect(outcome).toBe('upgraded');
  const before = (await cpState()).operations.length;
  await page.getByRole('list', { name: 'Apps' }).getByRole('button', { name: `More: ${RES.a1.label}`, exact: true }).click();
  await page.getByRole('dialog', { name: RES.a1.label }).getByRole('button', { name: 'Rename', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename app' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('after the upgrade');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  expect((await cpState()).operations.length).toBe(before + 1);
});
