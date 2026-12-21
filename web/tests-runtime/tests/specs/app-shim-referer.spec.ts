// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Every app page is given two shims, which come from the network: the control plane. Their
// requests must not name the app page's address in a Referer.

import { expect, test } from '../lib/fixtures.ts';
import { RES, contentFrame, cpState, open, signIn } from '../lib/rt.ts';

test("an app page's shims ask the control plane with no Referer naming the page", async ({ page }) => {
  await signIn(page);
  await open(page, RES.a1);
  const c = await contentFrame(page, RES.a1);
  const t0 = Date.now();
  // A page with a path and query of its own; the navigation may end the evaluation that starts it.
  await c.evaluate(() => location.assign('/landed-r4q?token=zv82')).catch(() => undefined);
  await expect.poll(() => c.evaluate(() => location.pathname).catch(() => null)).toBe('/landed-r4q');
  await expect(c.locator('#title')).toHaveText('Test app');
  const shims = async () => (await cpState()).shims.filter((s) => s.at >= t0);
  // The page's shims were asked for (no-cache: each load asks again), so there is something to judge.
  await expect.poll(async () => (await shims()).map((s) => s.name).sort(), { timeout: 10_000 }).toEqual(['device-shim.js', 'ws-shim.js']);
  for (const s of await shims()) {
    expect(s.referer, `${s.name}'s Referer named the app page`).not.toMatch(/r4q|zv82/);
  }
});
