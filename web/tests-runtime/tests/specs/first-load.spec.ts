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

// On a first visit the start page loads before any worker exists, so only the worker's claim
// makes it controlled.

import type { Page } from '@playwright/test';
import { expect, test } from '../lib/fixtures.ts';
import { D, HOST_API, RES, cpState, open, resourceFrame, setGlobalHooks, signIn, tab, workspace } from '../lib/rt.ts';

async function relayOnly(page: Page): Promise<void> {
  await page.route(`${D}/v1/connections`, async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    const body = JSON.parse(req.postData() ?? '{}') as Record<string, unknown>;
    await route.continue({ postData: JSON.stringify({ ...body, transport: 'relay' }) });
  });
}

async function appShown(page: Page): Promise<string> {
  const conn = await resourceFrame(page, RES.a1);
  const kid = conn.childFrames()[0];
  if (!kid) return '';
  return kid.evaluate(() => document.getElementById('app')?.textContent ?? '').catch(() => '');
}

const hint = (page: Page) => workspace(page).getByTestId('still-loading');

test.afterEach(async () => {
  await setGlobalHooks([]);
  await fetch(`${HOST_API}/app?never-image=0`);
});

// The pane's hint waits this long after open (StillLoading.tsx), plus a margin.
const PAST_HINT_MS = 8_000 + 1_000;

test('a first visit whose worker claims late, to an app with an image that never finishes: the app shows, and no hint over it', async ({ page }) => {
  test.setTimeout(60_000);
  await setGlobalHooks(['sw-late-claim']);
  await fetch(`${HOST_API}/app?never-image=1`);
  await relayOnly(page);
  await signIn(page);
  await open(page, RES.a1);
  const opened = Date.now();
  await expect(tab(page, RES.a1)).toHaveAttribute('data-path', 'relay');
  // sw-late-claim claims 5 s after the session opened.
  expect(await appShown(page), 'precondition: no app before the claim').toBe('');
  await expect.poll(() => appShown(page), { timeout: 20_000, message: 'the app, once the late claim lands' }).toBe(RES.a1.id);
  // A claim within 3 s of open is not late enough to prove anything: fail rather than pass.
  const took = Date.now() - opened;
  expect(took, `precondition: the claim came ${took} ms after open, not past the old 3 s give-up`).toBeGreaterThan(3_000);
  // The image never finishes, so the document never fires load.
  const kid = (await resourceFrame(page, RES.a1)).childFrames()[0];
  expect(await kid?.evaluate(() => (document.getElementById('never') as HTMLImageElement | null)?.complete), 'precondition: the image is still loading').toBe(false);
  const left = opened + PAST_HINT_MS - Date.now();
  if (left > 0) await page.waitForTimeout(left);
  await expect(hint(page), 'no hint over an app whose document has committed').toBeHidden();
  await expect(tab(page, RES.a1)).toHaveAttribute('data-status', 'open');
});

test('a label worker that does not come up: the pane says so at once, and Reload loads the frame again', async ({ page }) => {
  await setGlobalHooks(['sw-missing']);
  await signIn(page);
  await open(page, RES.a1);
  await expect(hint(page), 'a worker that did not come up is said').toBeVisible({ timeout: 4_000 });
  const before = (await cpState()).connections.filter((c) => c.resource === RES.a1.id).length;
  const old = await resourceFrame(page, RES.a1);
  await old.evaluate(() => {
    (window as unknown as { __fl02: number }).__fl02 = 1;
  });
  await setGlobalHooks([]);
  // Reload takes a press only 500 ms after the hint appeared (ARM_MS).
  await page.waitForTimeout(600);
  await hint(page).getByRole('button', { name: 'Reload' }).click();
  await expect.poll(() => appShown(page), { timeout: 30_000 }).toBe(RES.a1.id);
  await expect(hint(page)).toBeHidden();
  const after = (await cpState()).connections.filter((c) => c.resource === RES.a1.id).length;
  expect(after).toBe(before + 1);
  const conn = await resourceFrame(page, RES.a1);
  expect(await conn.evaluate(() => (window as unknown as { __fl02?: number }).__fl02 ?? null)).toBeNull();
});

test("a content word forged from the app's realm only shows or hides the hint: no reload, no reconnect, no permit", async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  await expect.poll(() => appShown(page), { timeout: 20_000 }).toBe(RES.a1.id);
  const conn = await resourceFrame(page, RES.a1);
  await conn.evaluate(() => {
    (window as unknown as { __fl03: number }).__fl03 = 1;
  });
  const before = (await cpState()).connections.length;
  // App script shares the connection frame's realm, so it can post as that frame.
  await conn.evaluate((d) => {
    for (let i = 0; i < 40; i++) {
      for (const s of ['loaded', 'loading', 'failed']) window.parent.postMessage({ v: 1, t: 'content', s }, d);
    }
  }, D);
  // Checked before the hint: a dashboard that acted on it would leave open, hint and all.
  await page.waitForTimeout(3_000);
  const marker = await conn.evaluate(() => (window as unknown as { __fl03?: number }).__fl03 ?? null).catch(() => null);
  expect(marker, 'the frame was not reloaded').toBe(1);
  expect((await cpState()).connections.length, 'no permit was asked for').toBe(before);
  await expect(tab(page, RES.a1), 'still the same connection').toHaveAttribute('data-status', 'open');
  expect(await appShown(page)).toBe(RES.a1.id);
  await expect(hint(page), 'the forged failed shows the hint').toBeVisible();
  await conn.evaluate((d) => window.parent.postMessage({ v: 1, t: 'content', s: 'loaded' }, d), D);
  await expect(hint(page)).toBeHidden();
});

test("a terminal's frame has no content word: one posted from it shows nothing", async ({ page }) => {
  await signIn(page);
  await open(page, RES.termA);
  const conn = await resourceFrame(page, RES.termA);
  await conn.evaluate((d) => window.parent.postMessage({ v: 1, t: 'content', s: 'failed' }, d), D);
  await page.waitForTimeout(1_000);
  await expect(hint(page), "a hint over a terminal, from its frame's content word").toHaveCount(0);
  await expect(tab(page, RES.termA)).toHaveAttribute('data-status', 'open');
});
