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

// The sidebar collapsed to its rail: one preference of the device's, on
// every page, kept across a reload; Focus hides it and leaving Focus brings
// the rail back.

import { expect, test } from '../lib/fixtures.ts';
import { RES, accountItem, accountMenu, open, setGlobalHooks, signIn, workspace } from '../lib/rt.ts';

test.afterEach(async () => {
  await setGlobalHooks([]);
});

test('the sidebar collapsed to its rail stays so on every page and after a reload; Focus leaves it as it was', async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, 'u1', '/apps');
  const rail = page.getByTestId('sidebar-rail');
  await expect(rail).toHaveCount(0);
  await page.getByRole('button', { name: 'Hide sidebar' }).click();
  await expect(rail).toBeVisible();
  await expect(page.getByRole('button', { name: 'Hide sidebar' })).toHaveCount(0);
  await expect(rail.getByRole('link', { name: 'Apps' })).toHaveAttribute('aria-current', 'page');
  await expect(rail.getByRole('link', { name: 'Apps' })).toHaveAttribute('title', 'Apps');

  // Kept across a reload, and on another page.
  await page.reload();
  await expect(rail).toBeVisible();
  await rail.getByRole('link', { name: 'Machines' }).click();
  await expect(page).toHaveURL(/\/machines$/);
  await expect(rail.getByRole('link', { name: 'Machines' })).toHaveAttribute('aria-current', 'page');
  await expect(rail.getByRole('link', { name: 'Apps' })).not.toHaveAttribute('aria-current', 'page');

  // On Workspaces too, its count at the icon; Focus hides the rail, and
  // leaving Focus brings the rail back, not the sidebar.
  await rail.getByRole('link', { name: /^Workspaces/ }).click();
  await open(page, RES.termA);
  // The count read out as WorkspaceCount has it (its sr-only parts).
  await expect(rail.getByRole('link', { name: /^Workspaces \(\s?1 workspace\)$/ })).toBeVisible();
  await (await accountItem(page, 'Focus')).click();
  await expect(rail).toHaveCount(0);
  await workspace(page).getByRole('button', { name: 'Exit focus' }).click();
  await expect(rail).toBeVisible();
  await expect(accountMenu(page)).toBeVisible();

  // Shown again: the sidebar, after a reload too.
  await rail.getByRole('button', { name: 'Show sidebar' }).click();
  await expect(rail).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Hide sidebar' })).toBeVisible();
  await expect(rail).toHaveCount(0);
});
