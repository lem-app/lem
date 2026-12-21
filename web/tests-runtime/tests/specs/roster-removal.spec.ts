// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Removing a browser is done when the machines have it: each is sent the roster, and each answers
// with its head under its own key. A machine the control plane withholds it from stays
// unconfirmed, on the remover's page and on every other browser of the account, until it answers.

import { expect, test } from '../lib/fixtures.ts';
import { ALPHA, BETA, addBrowser, browserAs, pinOwnMachines } from '../lib/browsers.ts';
import { D, cpState, go, setGlobalHooks, signIn } from '../lib/rt.ts';

test.describe.configure({ timeout: 180_000 });
// Browsers that hold nothing yet, so each can join the first one's roster.
test.use({ pinned: false });

test.afterEach(async () => {
  await setGlobalHooks([]);
});

test("a removal each machine confirms under its own key; one withheld stays unconfirmed until it does, on every browser", async ({ page, browser }) => {
  await pinOwnMachines(page);
  await signIn(page, 'u1', '/settings');
  const other = await browserAs(browser);
  await addBrowser(page, other, ALPHA);
  const lost = await browserAs(browser);
  await addBrowser(page, lost, ALPHA);

  // The control plane keeps the roster from beta.
  await setGlobalHooks([`roster-withhold:${BETA}`]);
  await go(page, '/settings');
  const list = page.getByRole('list', { name: 'Browsers' });
  await expect(list.getByRole('listitem')).toHaveCount(3);
  await list.getByRole('button', { name: /^Remove / }).last().click();
  const confirm = page.getByRole('alertdialog');
  await confirm.getByRole('button', { name: /^Remove / }).click();
  const machines = confirm.getByRole('list', { name: 'Machines' });
  const row = (alias: string) => machines.getByTestId('removal-machine').filter({ hasText: alias });
  await expect(row('alpha').getByTestId('removal-machine-status')).toHaveText('Confirmed', { timeout: 30_000 });
  await expect(row('beta').getByTestId('removal-machine-status')).toHaveText('Not reached yet', { timeout: 30_000 });
  await confirm.getByRole('button', { name: 'Done' }).click();

  const pending = page.getByTestId('removal-pending');
  await expect(pending).toContainText('Removal not yet confirmed on: beta');
  await expect(pending).not.toContainText('alpha');
  const signed = (await cpState()).signaling_in.filter((m) => m.type === 'roster.deliver');
  expect(signed.length, 'a delivery asked for each machine').toBeGreaterThanOrEqual(2);

  // Another browser of the account, at its next load: the same, from the machines' signed heads.
  await go(other, '/settings');
  await expect(other.getByTestId('removal-pending')).toContainText('Removal not yet confirmed on: beta', { timeout: 30_000 });

  // Delivered at last: confirmed everywhere, and the status goes.
  await setGlobalHooks([]);
  await pending.getByRole('button', { name: 'Try again' }).click();
  await expect(pending).toHaveCount(0, { timeout: 30_000 });
  await other.reload();
  await expect(other.getByRole('list', { name: 'Browsers' }).getByRole('listitem')).toHaveCount(2, { timeout: 30_000 });
  await expect(other.getByTestId('removal-pending')).toHaveCount(0);
});

test('a list of browsers the account never wrote: one action, a fresh sign-in, and it is restored', async ({ page, browser }) => {
  await pinOwnMachines(page);
  await signIn(page, 'u1', '/settings');
  const other = await browserAs(browser);
  await addBrowser(page, other, ALPHA);
  // As a control plane could: the account's slot holds a chain under another root.
  expect((await page.request.post(`${D}/__rt/roster-forge`)).status()).toBe(204);
  // A session that signed in a while ago.
  await page.goto(`${D}/auth/login?as=u1&stale=1&return_to=${encodeURIComponent('/machines')}`);
  const state = page.getByTestId('roster-state');
  await expect(state).toContainText("does not continue this browser's", { timeout: 30_000 });
  await expect(state.getByRole('button')).toHaveCount(1);
  await state.getByRole('button', { name: 'Restore your list of browsers' }).click();
  // Through the fresh sign-in and back: the restore goes on by itself, and is stored.
  await expect(page).toHaveURL(/\/machines$/, { timeout: 30_000 });
  await expect
    .poll(async () => (await cpState()).roster_puts.filter((p) => p.replace && p.stored).length, { timeout: 30_000 })
    .toBe(1);
  await expect(state).toBeHidden();
  // The other browser, at its next load, reads the list restored.
  await other.goto(`${D}/settings`);
  await expect(other.getByRole('list', { name: 'Browsers' }).getByRole('listitem')).toHaveCount(2, { timeout: 30_000 });
  await expect(other.getByTestId('roster-state')).toHaveCount(0);
});
