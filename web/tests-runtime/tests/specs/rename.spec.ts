// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// Renaming (docs/design/dashboard-workspace.md §3, rename): a terminal from
// its pane's More menu, an app from its card, a machine from its page. Every
// place that names it follows without a reload, and nothing reconnects: a
// frame's origin is its resource's ID, never its name.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { RES, activateFrame, cpState, go, open, resourceFrame, signIn, tab, workspace } from '../lib/rt.ts';

/** The rail, shown. */
async function rail(page: Page) {
  const r = page.getByRole('complementary', { name: 'Resources' });
  if (!(await r.isVisible())) await workspace(page).getByRole('button', { name: 'Resources', exact: true }).click();
  await expect(r).toBeVisible();
  return r;
}

test('a terminal renamed from its pane: the tab, the pane, the rail and the frame say the new name; nothing reconnects', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await open(page, RES.termA);
  const frame = await resourceFrame(page, RES.termA);
  const made = async () => (await cpState()).connections.filter((c) => c.resource === RES.termA.id).length;
  const before = await made();
  const wb = workspace(page);

  const more = wb.getByRole('button', { name: `More: ${RES.termA.label}`, exact: true });
  await more.click();
  await page.getByRole('menu', { name: `More: ${RES.termA.label}` }).getByRole('menuitem', { name: 'Rename…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename terminal' });
  const name = dialog.getByRole('textbox', { name: 'Name' });
  await expect(name).toHaveValue(RES.termA.label);
  await expect(name).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
  // The name is selected: typing replaces it.
  await page.keyboard.type('build logs');
  await expect(name).toHaveValue('build logs');
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(more.or(wb.getByRole('button', { name: 'More: build logs', exact: true }))).toBeFocused();

  await expect(tab(page, RES.termA)).toContainText('build logs');
  await expect(wb.getByRole('button', { name: 'More: build logs', exact: true })).toBeVisible();
  await expect(wb.locator('iframe[title="Terminal: build logs"]')).toHaveCount(1);
  const r = await rail(page);
  await expect(r.getByRole('list', { name: 'alpha' })).toContainText('build logs');
  expect((await cpState()).renames.at(-1)).toMatchObject({ machine: RES.termA.machine, resource: RES.termA.id, from: 'shell', to: 'build logs' });
  // The same frame and connection: it still answers.
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
  expect(await made()).toBe(before);
  await activateFrame(page, frame);
  await frame.locator('.xterm').click();
  await page.keyboard.type('echo renamed\r');
  await expect(frame.locator('.lem-test-rows')).toContainText('echo renamed');
});

test("a name another app on the machine has is refused in the dialog, with one to try; the app's card renames it", async ({ page }) => {
  await signIn(page);
  await go(page, `/machines/${RES.a1.machine}`);
  await page.getByRole('list', { name: 'Apps' }).getByRole('button', { name: `More: ${RES.a1.label}`, exact: true }).click();
  await page.getByRole('dialog', { name: RES.a1.label }).getByRole('button', { name: 'Rename', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename app' });
  const name = dialog.getByRole('textbox', { name: 'Name' });
  await expect(name).toHaveValue(RES.a1.label);
  await name.fill('App Two');
  await expect(dialog.getByText('This machine already has an app named App Two. Try App Two 2.')).toBeVisible();
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
  // Its own name, recased, is fine.
  await name.fill('App One');
  await expect(name).toHaveAttribute('aria-invalid', 'false');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('list', { name: 'Apps' }).getByRole('button', { name: 'Open App One', exact: true })).toBeVisible();
});

test('a machine renamed from its page: the page, the rail group and its tabs say the new name', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await open(page, RES.termA);
  await go(page, `/machines/${RES.termA.machine}`);
  await page.getByRole('button', { name: 'Rename', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename machine' });
  const name = dialog.getByRole('textbox', { name: 'Name' });
  await expect(name).toHaveValue('alpha');
  await name.fill('BETA');
  await expect(dialog.getByText('You already have a machine named BETA.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
  await name.fill('workstation');
  await name.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('heading', { name: 'workstation', level: 1 })).toBeVisible();
  expect((await cpState()).renames.at(-1)).toMatchObject({ machine: RES.termA.machine, from: 'alpha', to: 'workstation' });

  await go(page, '/workspace');
  await expect(tab(page, RES.termA)).toContainText('workstation');
  const r = await rail(page);
  await expect(r.getByRole('list', { name: 'workstation' })).toBeVisible();
  await expect(r.getByRole('list', { name: 'alpha' })).toHaveCount(0);
  await expect(workspace(page).getByText('on workstation').first()).toBeVisible();
});
