// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Updating a machine from the Machines page: the dialog, the request the machine gets, and the
// row's progress and result, in a real browser against the fake control plane.

import { expect, test } from '../lib/fixtures.ts';
import { D, RES, cpState, setHooks, signIn } from '../lib/rt.ts';

const ALPHA = RES.termA.machine;

test('the Update button asks the machine for the release the control plane offers, and the row follows it', async ({ page }) => {
  await signIn(page, 'u1', '/machines');
  await setHooks(page, [`engine:${ALPHA}:lem-0.2.2`, 'latest:v0.2.3']);
  await page.goto(`${D}/machines`);
  const row = page.getByRole('list', { name: 'Machines' }).getByRole('listitem').filter({ hasText: 'alpha' });
  await expect(row.getByText('Engine v0.2.2')).toBeVisible();
  await row.getByRole('button', { name: 'Update' }).click();
  const d = page.getByRole('dialog', { name: 'Update alpha' });
  await expect(d).toContainText('Lem Engine on alpha goes from v0.2.2 to v0.2.3.');
  await expect(d).toContainText('Open terminals keep running');
  const before = (await cpState()).updates.length;
  await d.getByRole('button', { name: 'Update to v0.2.3' }).click();
  await expect(d).toHaveCount(0);
  await expect(row.getByRole('status')).toContainText('Updating to v0.2.3');
  await expect(row.getByRole('button', { name: 'Update' })).toHaveCount(0);
  await expect(row.getByRole('status')).toHaveText('Updated to v0.2.3', { timeout: 20_000 });
  await expect(row.getByText('Engine v0.2.3')).toBeVisible();
  const sent = (await cpState()).updates.slice(before);
  expect(sent.map((u) => ({ machine: u.machine, version: u.version }))).toEqual([{ machine: ALPHA, version: '0.2.3' }]);
});

test("a refusal is shown on the row in the machine's words", async ({ page }) => {
  await signIn(page, 'u1', '/machines');
  await setHooks(page, [`engine:${ALPHA}:lem-0.2.2`, 'latest:v0.2.3', 'update-busy']);
  await page.goto(`${D}/machines`);
  const row = page.getByRole('list', { name: 'Machines' }).getByRole('listitem').filter({ hasText: 'alpha' });
  await row.getByRole('button', { name: 'Update' }).click();
  await page.getByRole('dialog', { name: 'Update alpha' }).getByRole('button', { name: 'Update to v0.2.3' }).click();
  await expect(row.getByRole('alert')).toHaveText('Update to v0.2.3 failed: An update is already running on this machine.');
});

test('an engine before machine.update gets no button', async ({ page }) => {
  await signIn(page, 'u1', '/machines');
  await setHooks(page, [`engine:${ALPHA}:lem-0.2.1`, 'latest:v0.2.3']);
  await page.goto(`${D}/machines`);
  const row = page.getByRole('list', { name: 'Machines' }).getByRole('listitem').filter({ hasText: 'alpha' });
  await expect(row.getByText('Engine v0.2.1')).toBeVisible();
  await expect(row.getByText('Update available')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Update' })).toHaveCount(0);
});
