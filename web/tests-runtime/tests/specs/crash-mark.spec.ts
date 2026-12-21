// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

import { expect, test } from '../lib/fixtures.ts';
import { SHARED_APP as APP, asAppGuest, openSharedApp } from '../lib/guest-app.ts';
import { D, cpState, originOf, signIn, since, tab, workspace } from '../lib/rt.ts';

const HELD = 'The dashboard stopped unexpectedly; shared apps were not restarted';

const made = async (from: number) => since((await cpState()).connections, from).filter((c) => c.resource === APP.id);

test('a load that finds the running mark starts no app shared by someone else until Resume; an ordinary reload starts it', async ({ page, context }) => {
  test.fixme(true, 'guests are refused until sharing works with browser keys');
  test.setTimeout(150_000);
  await asAppGuest(page);
  await signIn(page);
  await openSharedApp(page);
  const origin = await originOf(APP);
  const framed = () => page.frames().some((f) => f.url().startsWith(origin));

  // Left in the ordinary way, the page took its mark with it: the pane starts by itself.
  await page.reload();
  await expect(tab(page, APP)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  expect(await page.evaluate(() => sessionStorage.getItem('lem.running'))).toBe('1');

  // A page that died leaves its mark: planted before the next load's first script, as it would
  // be found.
  await context.addInitScript((d) => {
    if (window.top === window && location.origin === d) sessionStorage.setItem('lem.running', '1');
  }, D);
  const from = Date.now();
  await page.reload();
  const held = workspace(page).getByTestId('pane-held');
  await expect(held).toBeVisible({ timeout: 30_000 });
  await expect(held).toContainText(HELD);
  await page.waitForTimeout(5_000);
  expect(framed(), 'the shared app was framed on the load after a crash').toBe(false);
  expect(await made(from), 'a permit was asked for the shared app on the load after a crash').toEqual([]);
  await expect(held).toBeVisible();

  await held.getByRole('button', { name: 'Resume' }).click();
  await expect(tab(page, APP)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await expect(held).toBeHidden();
  expect(framed()).toBe(true);
});
