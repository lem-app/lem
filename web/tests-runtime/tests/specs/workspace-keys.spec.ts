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

// Where the keys go after a change of no act of the user's (ADR-0015 §6.3
// rule 3, WB-19; LEM_PANES on): another device moves the pane the user is
// typing in to another workspace. The keys come to the Workspace, the keys
// line says so, the current workspace stays, and a Tab, Enter typed for the
// terminal right after presses nothing (HUSH_MS): it would have shown a tab
// and given its frame the keys.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, SECURE, U1, activate, open, resourceFrame, setGlobalHooks, signIn, workspace } from '../lib/rt.ts';

test.afterEach(async () => {
  await setGlobalHooks([]);
});

interface StoredV2 {
  revision: number;
  state: {
    v: number;
    workspaces: { id: string; name?: string }[];
    panes: { id: string; ref: string }[];
    cells: unknown[];
  };
}

async function stored(page: Page): Promise<StoredV2 | null> {
  const all = (await (await page.request.get(`${D}/__rt/workspaces`)).json()) as Record<string, StoredV2>;
  return all.u1 ?? null;
}

/** The page is hidden and shown again: the dashboard reads the workspace again. */
const shownAgain = (page: Page) =>
  page.evaluate(() => {
    for (const v of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }
  });

test(`${SECURE} WB-19: another device moves the pane with the keys away: the keys to the Workspace, said, and Tab, Enter right after press nothing`, async ({ page }) => {
  await setGlobalHooks(['panes']);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'u1', '/workspace');
  // app one left, the terminal right, the keys in the terminal.
  await open(page, RES.a1);
  await workspace(page)
    .getByRole('group', { name: /^App: app one on / })
    .getByRole('button', { name: 'Split right' })
    .click();
  await open(page, RES.termA);
  await activate(page, RES.termA);
  const term = await resourceFrame(page, RES.termA);
  await expect.poll(() => term.evaluate(() => document.hasFocus())).toBe(true);

  // Another device: the terminal to a workspace of its own; app one alone here.
  await expect.poll(async () => (await stored(page))?.state.panes.length).toBe(2);
  const s = await stored(page);
  if (s === null) throw new Error('nothing stored');
  const pane = (ref: string) => s.state.panes.find((p) => p.ref === ref)?.id ?? '';
  const here = s.state.workspaces[0]?.id ?? '';
  const put = await page.request.put(`${D}/v1/workspace`, {
    headers: { Origin: D, 'Lem-User': U1 },
    data: {
      user_id: U1,
      revision: s.revision,
      state: {
        v: 2,
        workspaces: [{ id: here }, { id: 'work_moved01' }],
        panes: s.state.panes,
        cells: [
          { workspace: 0, weight: 10000, pane: pane(RES.a1.id) },
          { workspace: 1, weight: 10000, pane: pane(RES.termA.id) },
        ],
      },
    },
  });
  expect(put.status()).toBe(200);

  // Read again (a read when shown again waits out its spacing): the moment
  // the terminal's slot is hidden, the user's next keys, meant for it.
  const slot = workspace(page).getByTestId(`slot-${RES.termA.id}`);
  let moved = false;
  for (let i = 0; i < 8 && !moved; i++) {
    await shownAgain(page);
    moved = await page
      .waitForFunction((id) => document.querySelector(`[data-testid="slot-${id}"]`)?.classList.contains('hidden') === true, RES.termA.id, {
        polling: 'raf',
        timeout: 2500,
      })
      .then(() => true)
      .catch(() => false);
  }
  expect(moved, 'the other device’s document was never read').toBe(true);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');

  await page.waitForTimeout(1000);
  expect(
    await page.evaluate(() => document.activeElement?.tagName),
    `${SECURE} the Enter typed for the terminal gave a frame the keys`,
  ).not.toBe('IFRAME');
  await expect(page.getByTestId(`cover-${RES.a1.id}`), `${SECURE} app one was given the keys`).toHaveCount(1);
  await expect(workspace(page).getByTestId('keys-line')).toHaveText('Keys: Workspace. "shell" on "alpha" is no longer shown.');
  // The current workspace is this device's: app one, not the terminal's.
  await expect(workspace(page)).toHaveAttribute('data-layout', 'single');
  await expect(workspace(page).getByTestId(`slot-${RES.a1.id}`)).toBeVisible();
  await expect(slot).toBeHidden();
  // The keys line goes after a few seconds.
  await expect(workspace(page).getByTestId('keys-line')).toHaveText('', { timeout: 10_000 });
});
