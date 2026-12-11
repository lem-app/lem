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

// The panes switch on (ADR-0015 step 2, LEM_PANES; the fake CP's `panes`
// global hook): an account's version-1 workspace is migrated to version 2
// by the first page that reads it, which shows its panes as they were (now
// tiled, step 3); a second browser of the same user sees the same
// workspaces, and each picks up the other's change. Turned off again, a page
// leaves the version-2 document alone and says "Not saved".

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, RES, U1, setGlobalHooks, signIn, workspace } from '../lib/rt.ts';

test.afterEach(async () => {
  await setGlobalHooks([]);
});

interface StoredV2 {
  revision: number;
  state: {
    v: number;
    workspaces: { id: string }[];
    panes: { id: string; ref: string }[];
    cells: { workspace: number; parent?: number; weight: number; split?: string; pane?: string }[];
  };
}

/** The document the fake CP holds for u1. */
async function stored(page: Page): Promise<StoredV2 | null> {
  const all = (await (await page.request.get(`${D}/__rt/workspaces`)).json()) as Record<string, StoredV2>;
  return all.u1 ?? null;
}

/** The panes shown, left to right, by resource. */
const shown = (page: Page) =>
  workspace(page)
    .getByTestId('pane-head')
    .evaluateAll((els) =>
      els
        .map((e) => ({ x: e.getBoundingClientRect().x, id: e.querySelector('[data-status]')?.getAttribute('data-testid')?.slice(4) }))
        .sort((a, b) => a.x - b.x)
        .map((e) => e.id),
    );

/** The workspaces in the sidebar's list. */
const entries = (page: Page) => page.locator('[data-ws-entry]');

/** The page is hidden and shown again: the dashboard reads the workspace again. */
const shownAgain = (page: Page) =>
  page.evaluate(() => {
    for (const v of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }
  });

const tabDoc = (id: string, r: (typeof RES)[keyof typeof RES]) => ({
  id,
  machine_id: r.machine,
  kind: r.id.startsWith('trm_') ? 'terminal' : 'app',
  ref: r.id,
});

test('a version-1 workspace is migrated by the first page that reads it, and a second browser sees the same layout', async ({ browser }) => {
  // A version-1 account: termA, a1, a2; a2 left, termA right, the focus right.
  const one = await (await browser.newContext()).newPage();
  await one.setViewportSize({ width: 1440, height: 900 });
  await signIn(one, 'u1', '/workspace');
  const put = await one.request.put(`${D}/v1/workspace`, {
    headers: { Origin: D, 'Lem-User': U1 },
    data: {
      user_id: U1,
      revision: 0,
      state: {
        v: 1,
        tabs: [tabDoc('tab_aaaaaaaa', RES.termA), tabDoc('tab_bbbbbbbb', RES.a1), tabDoc('tab_cccccccc', RES.a2)],
        layout: 'split',
        panes: ['tab_cccccccc', 'tab_aaaaaaaa'],
        focus: 1,
      },
    },
  });
  expect(put.status()).toBe(200);

  // The switch on: the first page to read it migrates it and writes version 2.
  await setGlobalHooks(['panes']);
  await one.reload();
  const wb = workspace(one);
  await expect(wb).toHaveAttribute('data-layout', 'split');
  await expect(wb.getByTestId('pane-head')).toHaveCount(2);
  expect(await shown(one)).toEqual([RES.a2.id, RES.termA.id]);
  await expect(entries(one)).toHaveCount(2);
  await expect.poll(async () => (await stored(one))?.state.v).toBe(2);
  const v2 = await stored(one);
  expect(v2?.revision).toBe(2);
  // The two panes are the first workspace; a1, in no pane, a workspace of its own.
  expect(v2?.state.workspaces).toHaveLength(2);
  expect(v2?.state.panes.map((p) => p.ref)).toEqual([RES.termA.id, RES.a1.id, RES.a2.id]);
  expect(v2?.state.cells).toEqual([
    { workspace: 0, weight: 10000, split: 'row' },
    { workspace: 0, parent: 0, weight: 5000, pane: 'tab_cccccccc' },
    { workspace: 0, parent: 0, weight: 5000, pane: 'tab_aaaaaaaa' },
    { workspace: 1, weight: 10000, pane: 'tab_bbbbbbbb' },
  ]);

  // A second browser of the same user: the same layout, and nothing written for it.
  const two = await (await browser.newContext()).newPage();
  await two.setViewportSize({ width: 1440, height: 900 });
  await signIn(two, 'u1', '/workspace');
  await expect(workspace(two)).toHaveAttribute('data-layout', 'split');
  await expect(workspace(two).getByTestId(`slot-${RES.a2.id}`)).toBeVisible();
  await expect(workspace(two).getByTestId(`slot-${RES.termA.id}`)).toBeVisible();
  expect(await shown(two)).toEqual([RES.a2.id, RES.termA.id]);
  // a1, in the second workspace, is not started until it is shown.
  await entries(two).nth(1).click();
  await expect(workspace(two).getByTestId(`tab-${RES.a1.id}`)).toHaveAttribute('data-status', /^(idle|connecting|open)$/);
  await two.waitForTimeout(2000);
  expect((await stored(two))?.revision).toBe(2);

  // A change in the second reaches the first when it is shown again.
  await two.getByRole('button', { name: 'New workspace' }).first().click();
  await expect.poll(async () => (await stored(two))?.state.workspaces.length).toBe(3);
  await expect
    .poll(
      async () => {
        await shownAgain(one);
        await one.waitForTimeout(300);
        return entries(one).count();
      },
      { timeout: 20_000, intervals: [2100] },
    )
    .toBe(3);

  // Turned off again: a page leaves the version-2 document as it is, "Not saved".
  await setGlobalHooks([]);
  await two.reload();
  await expect(workspace(two).getByTestId('workspace-unsaved')).toBeVisible();
  const before = await stored(two);
  await two.waitForTimeout(2000);
  expect(await stored(two)).toEqual(before);

  await one.context().close();
  await two.context().close();
});
