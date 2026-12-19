// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The address of the Workspaces view, in a real browser's history.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { addTerminals, asked, resetTerminals, showWorkspace, storeWorkspaces } from '../lib/panes.ts';
import { D, RES, contentFrame, cpState, open, resourceFrame, signIn, tab, workspace, type Res } from '../lib/rt.ts';

// The IDs storeWorkspaces gives.
const at = (w: number, p: number) => `${D}/workspaces/work_caps00${w}/pane_caps00${p}`;
const connections = async () => (await cpState()).connections.length;
const stored = async (page: Page) => (await page.request.get(`${D}/__rt/workspaces`)).text();

async function twoWorkspaces(page: Page): Promise<[Res, Res]> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  const [a, b] = await addTerminals(page, 2);
  if (a === undefined || b === undefined) throw new Error('no terminals');
  await storeWorkspaces(page, [[a], [b]]);
  return [a, b];
}

test.afterEach(({ page }) => resetTerminals(page));

test('a reload and Back and Forward return to the workspace and pane of the address', async ({ page }) => {
  const [a, b] = await twoWorkspaces(page);
  await page.goto(at(0, 0));
  await expect(tab(page, a)).toHaveAttribute('data-status', 'open', { timeout: 30_000 });
  await showWorkspace(page, 1);
  await expect(page).toHaveURL(at(1, 1));
  await page.goBack();
  await expect(page).toHaveURL(at(0, 0));
  await expect(workspace(page).getByTestId(`slot-${a.id}`)).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(at(1, 1));
  await expect(workspace(page).getByTestId(`slot-${b.id}`)).toBeVisible();

  // Another tab of this browser showed the first workspace last.
  await page.evaluate(() => {
    for (const k of Object.keys(localStorage)) if (k.startsWith('lem.workspace.current')) localStorage.setItem(k, 'work_caps000');
  });
  const [a0 = 0, b0 = 0] = await asked([a, b]);
  await page.reload();
  await expect(workspace(page).getByTestId(`slot-${b.id}`)).toBeVisible();
  await expect(page).toHaveURL(at(1, 1));
  await expect.poll(() => asked([a, b])).toEqual([a0, b0 + 1]);
});

test('an unknown or malformed ID goes Home: nothing is made, and nothing connects', async ({ page }) => {
  await twoWorkspaces(page);
  const before = await stored(page);
  const from = await connections();
  // The layout comes last, when every pane in it could connect at once.
  let listed: Promise<unknown> = Promise.resolve();
  await page.route(`${D}/v1/workspace`, async (r) => {
    await listed;
    await page.waitForTimeout(300);
    await r.continue();
  });
  for (const path of ['/workspaces/work_someone_elses/pane_0001', '/workspaces/a.b', '/workspaces/x']) {
    listed = page.waitForResponse((r) => r.url().includes(`/v1/machines/${RES.termA.machine}/resources`));
    const read = page.waitForResponse(`${D}/v1/workspace`);
    await page.goto(D + path);
    await read;
    await expect(page, path).toHaveURL(`${D}/`);
    await expect(workspace(page)).toBeHidden();
    // Time for a frame that should not come.
    await page.waitForTimeout(500);
    await expect(page.locator('iframe')).toHaveCount(0);
  }
  expect(await stored(page)).toBe(before);
  expect(await connections()).toBe(from);
});

test('signed out, the address is returned to after signing in', async ({ page }) => {
  const [, b] = await twoWorkspaces(page);
  await page.context().clearCookies();
  await page.goto(at(1, 1));
  await page.getByRole('link', { name: /^Sign in/ }).first().click();
  await expect(page).toHaveURL(at(1, 1));
  await expect(workspace(page).getByTestId(`slot-${b.id}`)).toBeVisible();
});

test("a frame is told nothing of the page's address", async ({ page }) => {
  const told: string[] = [];
  page.on('request', (r) => {
    const referer = r.headers()['referer'];
    if (!r.url().startsWith(`${D}/`) && referer?.startsWith(D)) told.push(`${r.url()} from ${referer}`);
  });
  await signIn(page);
  await open(page, RES.a1);
  await expect(page).toHaveURL(/\/workspaces\/[\w-]+\/[\w-]+$/);
  // Loaded again, with the IDs in the address from the start.
  await page.reload();
  await contentFrame(page, RES.a1);
  const conn = await resourceFrame(page, RES.a1);
  expect(await conn.evaluate(() => document.referrer)).not.toContain('/workspaces');
  expect(told.filter((t) => t.includes('/workspaces'))).toEqual([]);
});
