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

// O-18 and O-19 through the real engine's HTTP handler (ADR-0003 §11.1):
// long-lived and large responses on one connection, and a tab closed in
// the middle of one. O-18 is a Chromium and Firefox row; its durations are
// the row's own (10 minutes, 2 GB), over the direct path (the relay's
// max-bps would make 2 GB take half an hour; the relay's transfers are the
// baseline's).
//
// The 10 minutes run with E2E_FULL=1 (pushes to the trunk). Otherwise the
// stream runs 90 s: past the 60 s idle timeouts of the paths it crosses, and
// past the 2 GB download beside it (about 70 s direct), so the same
// assertions hold over both at once, only shorter.

import { test, expect } from '../lib/fixtures.ts';
import { FULL, contentFrame, download, machineId, open, connectApp, signIn, sseUntil, tab } from '../lib/lem.ts';

const SEED = 0x0181;
const TICKS = FULL ? 600 : 90;

test('O-18: a long SSE stream (10 minutes with E2E_FULL=1) and a 2 GB download, at once, through the real engine', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'O-18 is a Chromium and Firefox row (ADR-0003 §11.1)');
  test.setTimeout(20 * 60_000);
  test.info().annotations.push({ type: 'O-18 stream', description: `${TICKS} s${FULL ? '' : ' (short run: E2E_FULL=1 for 600 s)'}` });
  await signIn(page);
  const app = await connectApp(page, await machineId(page, 'b'));
  await open(page, app);
  await expect(tab(page, app)).toHaveAttribute('data-path', 'direct', { timeout: 30_000 });
  const f = await contentFrame(page, app);
  const t0 = Date.now();
  const [sse, down] = await Promise.all([
    sseUntil(f, TICKS),
    (async () => {
      const r = await download(f, 2048, SEED);
      console.log(`O-18: 2 GB in ${Math.round((Date.now() - t0) / 1000)} s`);
      return r;
    })(),
  ]);
  expect(down.bytes).toBe(2048 * 1024 * 1024);
  expect(down.firstBad, 'a downloaded byte differs from what the app sent').toBe(-1);
  expect(sse).toBe(`tick ${TICKS}`);
  // The connection is still the one it was, and still serves.
  await expect(tab(page, app)).toHaveAttribute('data-status', 'open');
  expect(await f.evaluate(async () => (await fetch('/whoami?after-o18')).status)).toBe(200);
});

test('O-19: two tabs on one app; one closed mid-download, the other carries on', async ({ context }) => {
  test.setTimeout(10 * 60_000);
  const t1 = await context.newPage();
  await signIn(t1);
  const app = await connectApp(t1, await machineId(t1, 'a'));
  await open(t1, app);
  const f1 = await contentFrame(t1, app);
  const t2 = await context.newPage();
  await t2.goto(t1.url());
  await open(t2, app);
  const f2 = await contentFrame(t2, app);
  // The user leaves tab 2 for tab 1. The app origin's worker carries a
  // request over a connected connection frame, the focused one first
  // (label-sw pickConnection), and on a tie the one focused last. In a
  // browser only the tab in front is focused; Playwright keeps every page
  // focused, so tab 2's frame, given the keys as it opened, would carry tab
  // 1's download too and take it down as tab 2 closes. A click on tab 2's
  // dashboard (its breadcrumb, outside the frame) takes the focus out of
  // tab 2's frame, as going to another tab does in a browser.
  await t2.getByRole('navigation', { name: 'Breadcrumb' }).click();
  await t1.bringToFront();
  // Both tabs download; tab 2 is closed once it has read some of it.
  const d1 = download(f1, 300, SEED);
  const partial = await download(f2, 1024, SEED + 1, 20);
  expect(partial.firstBad).toBe(-1);
  expect(partial.bytes).toBeGreaterThanOrEqual(20 * 1024 * 1024);
  void download(f2, 1024, SEED + 2).catch(() => {});
  await t2.waitForTimeout(500);
  await t2.close();
  const r1 = await d1;
  expect(r1.bytes, 'tab 1 lost its download when tab 2 closed').toBe(300 * 1024 * 1024);
  expect(r1.firstBad).toBe(-1);
  await expect(tab(t1, app)).toHaveAttribute('data-status', 'open');
  expect(await f1.evaluate(async () => (await fetch('/whoami?after-o19')).status)).toBe(200);
  // And it can do it again: nothing of tab 2's streams holds the engine's side.
  expect((await download(f1, 50, SEED + 3)).firstBad).toBe(-1);
});
