// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Browsers of one account, linked as a person links them: Settings' Add browser on a trusted page
// and a machine's Use another browser on the joining one.

import type { Browser, Page } from '@playwright/test';
import { expect } from './fixtures.ts';
import { cpState, go, signIn, U1 } from './rt.ts';
import { seedPins } from './pins.ts';
import { hookContext } from './term-hook.ts';

export const ALPHA = 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MA';
export const BETA = 'm_01JDX5Q0Z8K3M4N5P6R7S8T9MB';

/** A browser of its own, signed in as u1, holding nothing yet: it can join another's roster. */
export async function browserAs(browser: Browser, userAgent?: string): Promise<Page> {
  const c = await browser.newContext({ ...(userAgent === undefined ? {} : { userAgent }), ignoreHTTPSErrors: true });
  await hookContext(c);
  const p = await c.newPage();
  await signIn(p);
  return p;
}

/** u1's own machines pinned in a page's context, as a browser that linked them holds them. */
export async function pinOwnMachines(page: Page): Promise<void> {
  const keys = (await cpState()).machine_keys;
  await seedPins(
    page.context(),
    [ALPHA, BETA].map((machine) => ({ user: U1, machine, ...keys[machine]! })),
  );
}

/** The trusted page adds the joining one. */
export async function addBrowser(trusted: Page, joining: Page, machine: string): Promise<void> {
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
