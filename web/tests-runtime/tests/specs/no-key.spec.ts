// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A guest (anything opened through a share) and a resource's own tab hold no key of this browser,
// so neither can prove itself to a machine: the dashboard does not connect for them, says so in
// fixed words, and nothing reaches the machine.

import { expect, test } from '../lib/fixtures.ts';
import { SHARED_APP, asAppGuest } from '../lib/guest-app.ts';
import { RES, cpState, go, setGlobalHooks, signIn, since, tab, workspace } from '../lib/rt.ts';
import { shellAt, tabRt } from '../lib/tab-shell.ts';

const GUEST_TEXT = "What others share with you can't be opened right now.";
const TAB_TEXT = 'This tab can\'t connect on its own. Open it from your Lem dashboard.';

async function signalingSince(t0: number) {
  return since((await cpState()).signaling_in, t0).map((m) => m.type);
}

test('a shared app: the pane says it cannot be opened, and no answer reaches the machine', async ({ page }) => {
  await asAppGuest(page);
  await signIn(page);
  const t0 = Date.now();
  await go(page, '/shared');
  await page.getByRole('list', { name: 'Shared with you' }).getByRole('button', { name: `Open ${SHARED_APP.label}` }).click();
  await expect(tab(page, SHARED_APP)).toHaveAttribute('data-status', 'failed');
  await expect(workspace(page).getByText(GUEST_TEXT, { exact: true })).toBeVisible();
  const s = await cpState();
  expect(since(s.connections, t0), 'a permit was asked for').toEqual([]);
  expect(await signalingSince(t0)).not.toContain('connection.answer');
});

test.describe('a resource in its own tab', () => {
  test.beforeEach(async () => {
    await setGlobalHooks(['own-tab', 'lem-shell']);
    await tabRt('reset');
  });
  test.afterEach(async () => {
    await setGlobalHooks([]);
  });

  test('the tab says it cannot connect on its own, and no answer reaches the machine', async ({ page, context }) => {
    await signIn(page);
    const t0 = Date.now();
    const p = await shellAt(context, RES.a1);
    await expect(p.getByTestId('tab-status')).toHaveAttribute('data-status', 'failed', { timeout: 30_000 });
    await expect(p.getByText(TAB_TEXT, { exact: true })).toBeVisible();
    const s = await cpState();
    expect(since(s.connections, t0), 'a permit was asked for').toEqual([]);
    expect(await signalingSince(t0)).not.toContain('connection.answer');
  });
});
